import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { runPinDigestCheck } from '../scripts/ci-pin-digest-check.mjs';

const ROOT = path.resolve(__dirname, '..');
const WORKFLOW_CHECK = path.join(ROOT, 'scripts', 'ci-workflow-check.mjs');
const PIN_CHECK = path.join(ROOT, 'scripts', 'ci-pin-digest-check.mjs');

const GOOD_SHA1 = '34e114876b0b11c390a56381ad16ebd13914f8d5';
const GOOD_SHA256 = '7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function writeFile(dir: string, relPath: string, content: string): void {
  const full = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

function makeMinimalValidRepo(overrides: Record<string, string> = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pin-digest-check-'));
  tempDirs.push(dir);
  const files: Record<string, string> = {
    '.github/workflows/ci.yml': `name: CI
on: [push]
permissions:
  contents: read
jobs:
  checks:
    runs-on: ubuntu-24.04
    timeout-minutes: 15
    services:
      redis:
        image: redis:7.4-alpine@sha256:${GOOD_SHA256}
    steps:
      - uses: actions/checkout@${GOOD_SHA1} # v4.3.1
      - run: echo ok
`,
    'scripts/install-demo.sh': `#!/usr/bin/env bash
DEMO_SHA256="${GOOD_SHA256}"
DEMO_COMMIT="${GOOD_SHA1}"
`,
    '.github/actions/ci-setup/s3-test-server-image.txt': `example/s3:1.0.0@sha256:${GOOD_SHA256}\n`,
    'docker-compose.yml': `services:
  redis:
    image: redis:7.4-alpine@sha256:${GOOD_SHA256}
`,
    'docker-compose.prod.yml': `services:
  web:
    image: \${EASYCONVERT_WEB_IMAGE:?set by deploy}
  redis:
    image: redis:7.4-alpine@sha256:${GOOD_SHA256}
`,
    'Dockerfile.web': `ARG BASE_IMAGE=node:24-slim@sha256:${GOOD_SHA256}
FROM \${BASE_IMAGE} AS runner
`,
    'Dockerfile.worker': `FROM debian:trixie-slim@sha256:${GOOD_SHA256} AS base
FROM base AS runner
`,
    'sdk/python/generator-requirements.txt': `httpx==0.28.1 \\\n    --hash=sha256:${GOOD_SHA256}\n`,
    'docker/sharp-libvips/requirements.txt': `meson==1.7.0 --hash=sha256:${GOOD_SHA256}\n`,
    ...overrides,
  };
  for (const [relPath, content] of Object.entries(files)) {
    writeFile(dir, relPath, content);
  }
  return dir;
}

describe('ci-pin-digest-check on this repository', () => {
  it('passes with zero errors across the real repository and audits hundreds of pins', async () => {
    const result = await runPinDigestCheck(ROOT);
    expect(result.errors).toEqual([]);
    expect(result.totalPins).toBeGreaterThan(100);
    expect(result.workflows).toBeGreaterThanOrEqual(12);
  });

  it('exits 0 via CLI on the repository root', () => {
    const res = spawnSync(process.execPath, [PIN_CHECK, '--root', ROOT], { encoding: 'utf8' });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('pin/digest check(s) passed');
  });

  it('wires workflow-lint (zizmor) and pin-digest jobs into ci.yml with pinned actions and minimal permissions', () => {
    const ci = parse(fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8')) as {
      jobs: Record<string, {
        'runs-on'?: string;
        'timeout-minutes'?: number;
        permissions?: Record<string, string>;
        services?: Record<string, { image?: string }>;
        steps: Array<{ uses?: string; run?: string; with?: Record<string, unknown> }>;
      }>;
    };

    const zizmorJob = ci.jobs['workflow-lint'];
    expect(zizmorJob['runs-on']).toBe('ubuntu-24.04');
    expect(zizmorJob['timeout-minutes']).toBe(5);
    expect(zizmorJob.permissions).toEqual({ contents: 'read' });
    const zizmorStep = zizmorJob.steps.find((s) => s.uses?.startsWith('zizmorcore/zizmor-action@'));
    expect(zizmorStep?.uses).toBe('zizmorcore/zizmor-action@1b4550e929643b8b26a62303c6bd64814271a4f1');
    expect(zizmorStep?.with).toMatchObject({
      version: '1.33.1',
      persona: 'regular',
      'online-audits': false,
      'strict-collection': true,
      'advanced-security': false,
      annotations: true,
      config: '.github/zizmor.yml',
    });
    expect(fs.existsSync(path.join(ROOT, '.github', 'zizmor.yml'))).toBe(true);

    const pinJob = ci.jobs['pin-digest'];
    expect(pinJob['runs-on']).toBe('ubuntu-24.04');
    expect(pinJob['timeout-minutes']).toBe(5);
    expect(pinJob.permissions).toEqual({ contents: 'read' });
    const pinRun = pinJob.steps.map((s) => s.run ?? '').join('\n');
    expect(pinRun).toContain('node scripts/ci-workflow-check.mjs');
    expect(pinRun).toContain('node scripts/ci-pin-digest-check.mjs');

    expect(ci.jobs.tests.services?.redis?.image).toMatch(/^redis:7\.4-alpine@sha256:[0-9a-f]{64}$/);
    expect(ci.jobs.integration.services?.redis?.image).toMatch(/^redis:7\.4-alpine@sha256:[0-9a-f]{64}$/);
  });
});

describe('ci-pin-digest-check negative cases', () => {
  it('passes on a minimal valid fixture workspace', async () => {
    const dir = makeMinimalValidRepo();
    const res = await runPinDigestCheck(dir);
    expect(res.errors).toEqual([]);
    expect(res.totalPins).toBeGreaterThan(8);
  });

  it('rejects unpinned workflow service images, floating action tags, and missing version comments', async () => {
    const dir = makeMinimalValidRepo({
      '.github/workflows/ci.yml': `name: CI
on: [push]
permissions:
  contents: read
jobs:
  checks:
    runs-on: ubuntu-24.04
    timeout-minutes: 15
    services:
      redis:
        image: redis:7-alpine
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@${GOOD_SHA1}
      - run: echo ok
`,
    });
    const res = await runPinDigestCheck(dir);
    expect(res.errors.some((e) => e.includes('service redis'))).toBe(true);
    expect(res.errors.some((e) => e.includes('actions/checkout@v4'))).toBe(true);
    expect(res.errors.some((e) => e.includes(`actions/setup-node@${GOOD_SHA1}`))).toBe(true);
  });

  it('rejects malformed, uppercase, and placeholder digests in shell scripts and compose/Dockerfiles', async () => {
    const dir = makeMinimalValidRepo({
      'scripts/install-demo.sh': `#!/usr/bin/env bash
BAD_LEN_SHA256="abcdef1234"
UPPER_SHA256="${GOOD_SHA256.toUpperCase()}"
ZERO_SHA256="${'0'.repeat(64)}"
BAD_COMMIT="main"
`,
      'docker-compose.yml': `services:
  redis:
    image: redis:7.4-alpine
`,
      'Dockerfile.web': `FROM node:24-slim AS runner
`,
      'docker/sharp-libvips/requirements.txt': `meson==1.7.0 --hash=sha256:not-a-valid-hex\n`,
    });
    const res = await runPinDigestCheck(dir);
    expect(res.errors.some((e) => e.includes('BAD_LEN_SHA256'))).toBe(true);
    expect(res.errors.some((e) => e.includes('UPPER_SHA256'))).toBe(true);
    expect(res.errors.some((e) => e.includes('ZERO_SHA256') && e.includes('placeholder'))).toBe(true);
    expect(res.errors.some((e) => e.includes('BAD_COMMIT'))).toBe(true);
    expect(res.errors.some((e) => e.includes('docker-compose.yml') && e.includes('service redis'))).toBe(true);
    expect(res.errors.some((e) => e.includes('Dockerfile.web') && e.includes('FROM'))).toBe(true);
    expect(res.errors.some((e) => e.includes('requirements.txt') && e.includes('invalid Python hash'))).toBe(true);
  });

  it('rejects string-shorthand job.container, docker:// placeholder digests, multiline uses, unpinned inline images, and sharp-libvips/Dockerfile SHA256 pins without false positives on run: scripts', async () => {
    const dir = makeMinimalValidRepo({
      '.github/workflows/ci.yml': `name: CI
on: [push]
permissions:
  contents: read
jobs:
  checks:
    runs-on: ubuntu-24.04
    timeout-minutes: 15
    container: node:24-slim
    steps:
      - uses: "actions/checkout@${GOOD_SHA1}" # v4.3.1
      - uses: >-
          actions/setup-node@${GOOD_SHA1}
      - uses: docker://alpine@sha256:${'0'.repeat(64)}
      - name: Inline fixture and image check
        run: |
          uses: not-a-workflow-uses-key
          sample_image="fixtures/photo.png"
          redis_image="redis:7-alpine"
          echo ok
`,
      'scripts/install-demo.sh': `#!/usr/bin/env bash
readonly DEMO_SHA256="not-a-sha"
`,
      'docker/sharp-libvips/env.sh': `UPSTREAM_ARCHIVE_SHA256="deadbeef"\n`,
      'docker/sharp-libvips/sources.sha256': `${'a'.repeat(64)}  https://example.com/placeholder.tar.gz\n`,
      'Dockerfile.worker': `FROM debian:trixie-slim@sha256:${GOOD_SHA256} AS base
ARG SEVEN_ZIP_SHA256_X64=short
`,
    });
    const res = await runPinDigestCheck(dir);
    expect(res.errors.some((e) => e.includes('job checks container'))).toBe(true);
    expect(res.errors.some((e) => e.includes('docker uses') && e.includes('placeholder'))).toBe(true);
    expect(res.errors.some((e) => e.includes(`actions/setup-node@${GOOD_SHA1}`) && e.includes('version comment'))).toBe(true);
    expect(res.errors.some((e) => e.includes('inline redis_image'))).toBe(true);
    expect(res.errors.some((e) => e.includes('not-a-workflow-uses-key'))).toBe(false);
    expect(res.errors.some((e) => e.includes('fixtures/photo.png'))).toBe(false);
    expect(res.errors.some((e) => e.includes('DEMO_SHA256'))).toBe(true);
    expect(res.errors.some((e) => e.includes('docker/sharp-libvips/env.sh') && e.includes('UPSTREAM_ARCHIVE_SHA256'))).toBe(true);
    expect(res.errors.some((e) => e.includes('docker/sharp-libvips/sources.sha256') && e.includes('placeholder'))).toBe(true);
    expect(res.errors.some((e) => e.includes('Dockerfile.worker') && e.includes('SEVEN_ZIP_SHA256_X64'))).toBe(true);
  });
});

describe('ci-workflow-check timeout ceiling and service image enforcement', () => {
  it('rejects lightweight jobs over 10 minutes, standard jobs over 60 minutes, and unpinned service/container images', () => {
    const dir = makeMinimalValidRepo({
      '.github/workflows/ci.yml': `name: CI
on: [push]
permissions:
  contents: read
jobs:
  verify:
    runs-on: ubuntu-24.04
    timeout-minutes: 25
    steps:
      - run: echo ok
  checks:
    runs-on: ubuntu-24.04
    timeout-minutes: 90
    container: node:24-slim
    services:
      redis:
        image: redis:7-alpine
    steps:
      - run: echo ok
`,
      '.github/workflows/nightly.yml': `name: Nightly
on: [workflow_dispatch]
permissions:
  contents: read
jobs:
  realworld-gate:
    runs-on: ubuntu-24.04
    timeout-minutes: 15
    steps:
      - run: echo ok
`,
    });
    const res = spawnSync(process.execPath, [WORKFLOW_CHECK, '--root', dir], { encoding: 'utf8' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('job verify: timeout-minutes must be an integer from 1 to 10');
    expect(res.stderr).toContain('job checks: timeout-minutes must be an integer from 1 to 60');
    expect(res.stderr).toContain('job checks container: image must be pinned by @sha256 digest');
    expect(res.stderr).toContain('job checks service redis: image must be pinned by @sha256 digest');
    expect(res.stderr).toContain('job realworld-gate: timeout-minutes must be an integer from 1 to 10');
  });

  it('rejects setup-node caching or missing package-manager-cache: false in tag-triggered publishing workflows', () => {
    const dir = makeMinimalValidRepo({
      '.github/workflows/publish-demo.yml': `name: Publish Demo
on:
  push:
    tags:
      - "sdk-v*"
permissions: {}
jobs:
  publish:
    runs-on: ubuntu-24.04
    timeout-minutes: 10
    steps:
      - name: Setup with npm cache
        uses: actions/setup-node@${GOOD_SHA1} # v4.4.0
        with:
          node-version: "24"
          cache: "npm"
      - name: Setup omitting package-manager-cache
        uses: actions/setup-node@${GOOD_SHA1} # v4.4.0
        with:
          node-version: "24"
      - name: Setup safe
        uses: actions/setup-node@${GOOD_SHA1} # v4.4.0
        with:
          node-version: "24"
          package-manager-cache: false
`,
    });
    const res = spawnSync(process.execPath, [WORKFLOW_CHECK, '--root', dir], { encoding: 'utf8' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('Setup with npm cache): actions/setup-node must not enable cache in a publishing workflow');
    expect(res.stderr).toContain('Setup with npm cache): actions/setup-node must set package-manager-cache: false in a publishing workflow');
    expect(res.stderr).toContain('Setup omitting package-manager-cache): actions/setup-node must set package-manager-cache: false in a publishing workflow');
    expect(res.stderr).not.toContain('Setup safe');
  });
});
