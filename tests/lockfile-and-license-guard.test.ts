import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO_ROOT = process.cwd();
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'guard-lockfile-and-licenses.mjs');
const TIMEOUT_MS = 30_000;

const VALID_SHA256 = 'a'.repeat(64);
const VALID_SHA512 = 'sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface FixtureOverrides {
  packageJson?: Record<string, unknown>;
  lockfile?: Record<string, unknown>;
  allowlist?: Record<string, unknown>;
  pyGenReq?: string;
  pySharpReq?: string;
  vtracerCargoLock?: string;
  quantizrCargoLock?: string;
  vtracerPinnedCargoLock?: string;
  oxipngPinnedCargoLock?: string;
  extraCargoLockFiles?: Record<string, string>;
  dockerfileWeb?: string;
  dockerfileWorker?: string;
  tsSdkPkg?: Record<string, unknown>;
  pySdkToml?: string;
  docsSitePackageJson?: Record<string, unknown>;
  docsSiteLockfile?: Record<string, unknown>;
}

function writeFileEnsureDir(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function createFixtureWorkspace(overrides: FixtureOverrides = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lockfile-guard-'));
  tempDirs.push(dir);

  const packageJson = overrides.packageJson ?? {
    name: 'fixture-app',
    version: '1.0.0',
    dependencies: { alpha: '^1.0.0' },
    devDependencies: { 'openapi-fetch': '0.17.0', 'dev-helper': '^2.0.0' },
  };
  const lockfile = overrides.lockfile ?? {
    name: 'fixture-app',
    lockfileVersion: 3,
    packages: {
      '': {
        name: 'fixture-app',
        version: '1.0.0',
        dependencies: { alpha: '^1.0.0' },
        devDependencies: { 'openapi-fetch': '0.17.0', 'dev-helper': '^2.0.0' },
      },
      'node_modules/alpha': {
        version: '1.0.0',
        resolved: 'https://registry.npmjs.org/alpha/-/alpha-1.0.0.tgz',
        integrity: VALID_SHA512,
        license: 'MIT',
      },
      'node_modules/openapi-fetch': {
        version: '0.17.0',
        resolved: 'https://registry.npmjs.org/openapi-fetch/-/openapi-fetch-0.17.0.tgz',
        integrity: VALID_SHA512,
        dev: true,
        license: 'MIT',
      },
      'node_modules/dev-helper': {
        version: '2.0.0',
        resolved: 'https://registry.npmjs.org/dev-helper/-/dev-helper-2.0.0.tgz',
        integrity: VALID_SHA512,
        dev: true,
        license: '(MIT OR GPL-3.0-or-later)',
      },
    },
  };
  const allowlist = overrides.allowlist ?? {
    allowed: ['MIT', 'Apache-2.0', 'ISC'],
    exceptions: {},
    devAllowed: ['BlueOak-1.0.0', 'Unlicense'],
    devExceptions: {},
  };

  writeFileEnsureDir(path.join(dir, 'package.json'), JSON.stringify(packageJson, null, 2));
  writeFileEnsureDir(path.join(dir, 'package-lock.json'), JSON.stringify(lockfile, null, 2));
  writeFileEnsureDir(path.join(dir, 'licenses.allow.json'), JSON.stringify(allowlist, null, 2));
  writeFileEnsureDir(
    path.join(dir, 'sdk/python/generator-requirements.txt'),
    overrides.pyGenReq ?? `httpx2==2.16.0 \\\n    --hash=sha256:${VALID_SHA256}\n`
  );
  writeFileEnsureDir(
    path.join(dir, 'docker/sharp-libvips/requirements.txt'),
    overrides.pySharpReq ?? `meson==1.12.1 --hash=sha256:${VALID_SHA256}\n`
  );
  writeFileEnsureDir(
    path.join(dir, 'scripts/vtracer-pixels/Cargo.lock'),
    overrides.vtracerCargoLock ??
      `version = 4\n\n[[package]]\nname = "png"\nversion = "0.17.16"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\nchecksum = "${VALID_SHA256}"\n`
  );
  writeFileEnsureDir(
    path.join(dir, 'scripts/quantizr-pixels/Cargo.lock'),
    overrides.quantizrCargoLock ?? `version = 4\n\n[[package]]\nname = "quantizr-pixels"\nversion = "0.1.0"\n`
  );
  writeFileEnsureDir(
    path.join(dir, 'scripts/vtracer-notices/upstream/Cargo.lock.pinned'),
    overrides.vtracerPinnedCargoLock ??
      `version = 4\n\n[[package]]\nname = "adler2"\nversion = "2.0.1"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\nchecksum = "${VALID_SHA256}"\n`
  );
  writeFileEnsureDir(
    path.join(dir, 'scripts/oxipng-notices/upstream/Cargo.lock.pinned'),
    overrides.oxipngPinnedCargoLock ??
      `version = 4\n\n[[package]]\nname = "aho-corasick"\nversion = "1.1.4"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\nchecksum = "${VALID_SHA256}"\n`
  );
  for (const [relPath, content] of Object.entries(overrides.extraCargoLockFiles ?? {})) {
    writeFileEnsureDir(path.join(dir, relPath), content);
  }
  writeFileEnsureDir(
    path.join(dir, 'Dockerfile.web'),
    overrides.dockerfileWeb ??
      `ARG NODE_IMAGE=node:24.20.0-trixie-slim@sha256:${VALID_SHA256}\nARG WORKER_IMAGE=\${NODE_IMAGE}\nFROM \${NODE_IMAGE} AS webbuilder\nFROM \${WORKER_IMAGE} AS web\n`
  );
  writeFileEnsureDir(
    path.join(dir, 'Dockerfile.worker'),
    overrides.dockerfileWorker ??
      `ARG NODE_IMAGE=node:24.20.0-trixie-slim@sha256:${VALID_SHA256}\nFROM \${NODE_IMAGE} AS builder\nFROM scratch AS stage2\nFROM \${NODE_IMAGE} AS runner\n`
  );
  writeFileEnsureDir(
    path.join(dir, 'sdk/typescript/package.json'),
    JSON.stringify(
      overrides.tsSdkPkg ?? {
        name: 'filefairy-sdk',
        version: '2.0.0',
        license: 'Apache-2.0',
        dependencies: { 'openapi-fetch': '0.17.0' },
      },
      null,
      2
    )
  );
  if (overrides.docsSitePackageJson !== undefined) {
    writeFileEnsureDir(path.join(dir, 'docs-site/package.json'), JSON.stringify(overrides.docsSitePackageJson, null, 2));
  }
  if (overrides.docsSiteLockfile !== undefined) {
    writeFileEnsureDir(path.join(dir, 'docs-site/package-lock.json'), JSON.stringify(overrides.docsSiteLockfile, null, 2));
  }
  writeFileEnsureDir(
    path.join(dir, 'sdk/python/pyproject.toml'),
    overrides.pySdkToml ??
      `[project]\nname = "filefairy-sdk"\nrequires-python = ">=3.11"\nclassifiers = ["License :: OSI Approved :: Apache Software License"]\n`
  );

  return dir;
}

function runGuard(rootDir: string): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, [SCRIPT, '--root', rootDir], {
    cwd: rootDir,
    encoding: 'utf8',
    timeout: TIMEOUT_MS,
  });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

describe('P1-4 lockfile integrity, pin digests, and dev dependency licence guard', () => {
  it('passes against the committed repository manifests, lockfiles, and Dockerfiles', () => {
    const res = runGuard(REPO_ROOT);
    expect(res.stderr).toBe('');
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('Lockfile and licence guard passed:');
    expect(res.stdout).toMatch(/\d+ npm entries \(\d+ dev\), \d+ Python hash pins, \d+ Cargo crates, \d+ Dockerfile image digests\./);
  });

  it('passes on a clean baseline fixture including dual-licensed (MIT OR GPL-3.0-or-later) dev dependencies', () => {
    const dir = createFixtureWorkspace();
    const res = runGuard(dir);
    expect(res.stderr).toBe('');
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('3 npm entries (2 dev), 2 Python hash pins, 3 Cargo crates, 2 Dockerfile image digests.');
  });

  it('accepts root workspace links and workspace package entries declared in package.json workspaces', () => {
    const dir = createFixtureWorkspace({
      packageJson: {
        name: 'fixture-app',
        version: '1.0.0',
        workspaces: ['packages/*'],
        dependencies: { alpha: '^1.0.0', 'demo-ws': '*' },
        devDependencies: { 'openapi-fetch': '0.17.0', 'dev-helper': '^2.0.0' },
      },
      lockfile: {
        name: 'fixture-app',
        lockfileVersion: 3,
        packages: {
          '': {
            name: 'fixture-app',
            version: '1.0.0',
            dependencies: { alpha: '^1.0.0', 'demo-ws': '*' },
            devDependencies: { 'openapi-fetch': '0.17.0', 'dev-helper': '^2.0.0' },
          },
          'node_modules/alpha': {
            version: '1.0.0',
            resolved: 'https://registry.npmjs.org/alpha/-/alpha-1.0.0.tgz',
            integrity: VALID_SHA512,
            license: 'MIT',
          },
          'node_modules/demo-ws': { resolved: 'packages/demo-ws', link: true },
          'packages/demo-ws': { version: '1.0.0', license: 'Apache-2.0', dependencies: { alpha: '1.0.0' } },
          'node_modules/openapi-fetch': {
            version: '0.17.0',
            resolved: 'https://registry.npmjs.org/openapi-fetch/-/openapi-fetch-0.17.0.tgz',
            integrity: VALID_SHA512,
            dev: true,
            license: 'MIT',
          },
          'node_modules/dev-helper': {
            version: '2.0.0',
            resolved: 'https://registry.npmjs.org/dev-helper/-/dev-helper-2.0.0.tgz',
            integrity: VALID_SHA512,
            dev: true,
            license: '(MIT OR GPL-3.0-or-later)',
          },
        },
      },
    });
    writeFileEnsureDir(
      path.join(dir, 'packages/demo-ws/package.json'),
      JSON.stringify({ name: 'demo-ws', version: '1.0.0', license: 'Apache-2.0', dependencies: { alpha: '1.0.0' } }, null, 2)
    );
    const res = runGuard(dir);
    expect(res.stderr).toBe('');
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('4 npm entries (2 dev),');
  });

  it('fails closed on a workspace-named link to another path or a workspace entry whose version or dependencies drift', () => {
    const dir = createFixtureWorkspace({
      packageJson: {
        name: 'fixture-app',
        version: '1.0.0',
        workspaces: ['packages/*'],
        dependencies: { alpha: '^1.0.0', 'demo-ws': '*' },
        devDependencies: { 'openapi-fetch': '0.17.0', 'dev-helper': '^2.0.0' },
      },
      lockfile: {
        name: 'fixture-app',
        lockfileVersion: 3,
        packages: {
          '': {
            dependencies: { alpha: '^1.0.0', 'demo-ws': '*' },
            devDependencies: { 'openapi-fetch': '0.17.0', 'dev-helper': '^2.0.0' },
          },
          'node_modules/alpha': {
            version: '1.0.0',
            resolved: 'https://registry.npmjs.org/alpha/-/alpha-1.0.0.tgz',
            integrity: VALID_SHA512,
            license: 'MIT',
          },
          'node_modules/demo-ws': { resolved: 'file:../../evil', link: true },
          'packages/demo-ws': { version: '2.0.0', license: 'Apache-2.0', dependencies: { alpha: '^1.0.0' } },
          'node_modules/openapi-fetch': {
            version: '0.17.0',
            resolved: 'https://registry.npmjs.org/openapi-fetch/-/openapi-fetch-0.17.0.tgz',
            integrity: VALID_SHA512,
            dev: true,
            license: 'MIT',
          },
          'node_modules/dev-helper': {
            version: '2.0.0',
            resolved: 'https://registry.npmjs.org/dev-helper/-/dev-helper-2.0.0.tgz',
            integrity: VALID_SHA512,
            dev: true,
            license: 'MIT',
          },
        },
      },
    });
    writeFileEnsureDir(
      path.join(dir, 'packages/demo-ws/package.json'),
      JSON.stringify({ name: 'demo-ws', version: '1.0.0', license: 'Apache-2.0', dependencies: { alpha: '1.0.0' } }, null, 2)
    );
    const res = runGuard(dir);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('node_modules/demo-ws": link/workspace entries are not allowed');
    expect(res.stderr).toContain('packages/demo-ws": workspace version 2.0.0 differs from packages/demo-ws/package.json (1.0.0)');
    expect(res.stderr).toContain('root workspace packages/demo-ws dependencies.alpha (^1.0.0) differs from package.json (1.0.0)');
  });

  it('fails closed on non-HTTPS, non-npmjs, credentialed, or missing resolved URLs and weak/missing integrity hashes', () => {
    const dir = createFixtureWorkspace({
      lockfile: {
        name: 'fixture-app',
        lockfileVersion: 3,
        packages: {
          '': {
            dependencies: { alpha: '^1.0.0' },
            devDependencies: { 'openapi-fetch': '0.17.0', 'dev-helper': '^2.0.0' },
          },
          'node_modules/alpha': {
            version: '1.0.0',
            resolved: 'http://registry.npmjs.org/alpha/-/alpha-1.0.0.tgz',
            integrity: 'sha1-deadbeef',
            license: 'MIT',
          },
          'node_modules/openapi-fetch': {
            version: '0.17.0',
            resolved: 'https://evil.example.org/openapi-fetch.tgz',
            integrity: VALID_SHA512,
            dev: true,
            license: 'MIT',
          },
          'node_modules/dev-helper': {
            version: '2.0.0',
            resolved: 'https://user:pass@registry.npmjs.org/dev-helper/-/dev-helper-2.0.0.tgz',
            dev: true,
            license: 'MIT',
          },
        },
      },
    });
    const res = runGuard(dir);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('node_modules/alpha": resolved URL must use https://registry.npmjs.org/');
    expect(res.stderr).toContain('node_modules/alpha": missing or non-sha512 integrity digest');
    expect(res.stderr).toContain('node_modules/openapi-fetch": resolved URL must use https://registry.npmjs.org/');
    expect(res.stderr).toContain('node_modules/dev-helper": resolved URL must use https://registry.npmjs.org/');
    expect(res.stderr).toContain('node_modules/dev-helper": missing or non-sha512 integrity digest');
  });

  it('fails closed on package.json <-> package-lock.json root dependency drift', () => {
    const dir = createFixtureWorkspace({
      packageJson: {
        name: 'fixture-app',
        version: '1.0.0',
        dependencies: { alpha: '^2.0.0' },
        devDependencies: { 'openapi-fetch': '0.17.0', 'dev-helper': '^2.0.0' },
      },
    });
    const res = runGuard(dir);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('package-lock.json root dependencies.alpha (^1.0.0) differs from package.json (^2.0.0)');
  });

  it('fails closed on copyleft, missing, or stale-exception devDependencies', () => {
    const dir = createFixtureWorkspace({
      allowlist: {
        allowed: ['MIT'],
        exceptions: {},
        devAllowed: [],
        devExceptions: {
          'ghost-dev@9.9.9': { license: 'MIT', reason: 'stale entry' },
        },
      },
      lockfile: {
        name: 'fixture-app',
        lockfileVersion: 3,
        packages: {
          '': {
            dependencies: { alpha: '^1.0.0' },
            devDependencies: { 'openapi-fetch': '0.17.0', 'dev-helper': '^2.0.0' },
          },
          'node_modules/alpha': {
            version: '1.0.0',
            resolved: 'https://registry.npmjs.org/alpha/-/alpha-1.0.0.tgz',
            integrity: VALID_SHA512,
            license: 'MIT',
          },
          'node_modules/openapi-fetch': {
            version: '0.17.0',
            resolved: 'https://registry.npmjs.org/openapi-fetch/-/openapi-fetch-0.17.0.tgz',
            integrity: VALID_SHA512,
            dev: true,
            license: 'AGPL-3.0-only',
          },
          'node_modules/dev-helper': {
            version: '2.0.0',
            resolved: 'https://registry.npmjs.org/dev-helper/-/dev-helper-2.0.0.tgz',
            integrity: VALID_SHA512,
            dev: true,
          },
        },
      },
    });
    const res = runGuard(dir);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('dev dependency openapi-fetch@0.17.0: licence "AGPL-3.0-only" is not allowed');
    expect(res.stderr).toContain('dev dependency dev-helper@2.0.0: missing licence in lockfile');
    expect(res.stderr).toContain('stale devException ghost-dev@9.9.9');
  });

  it('fails closed on unhashed Python requirements, unpinned Cargo crates, unpinned Docker images, and drifted SDK manifests', () => {
    const dir = createFixtureWorkspace({
      pyGenReq: 'httpx2==2.16.0\n--extra-index-url https://evil.example.test/simple\n',
      vtracerCargoLock:
        'version = 4\n\n[[package]]\nname = "evil"\nversion = "0.1.0"\nsource = "git+https://github.com/example/evil"\n',
      dockerfileWorker: 'ARG NODE_IMAGE=node:24-slim\nFROM ${NODE_IMAGE} AS builder\nFROM ubuntu:24.04 AS tools\n',
      tsSdkPkg: {
        name: 'filefairy-sdk',
        version: '2.0.0',
        license: 'GPL-3.0-only',
        dependencies: { 'openapi-fetch': '^0.17.0' },
      },
    });
    const res = runGuard(dir);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('sdk/python/generator-requirements.txt: httpx2==2.16.0 is missing --hash=sha256:<64-hex>');
    expect(res.stderr).toContain('sdk/python/generator-requirements.txt: forbidden URL, editable install, or index override');
    expect(res.stderr).toContain('scripts/vtracer-pixels/Cargo.lock: evil@0.1.0 uses disallowed source');
    expect(res.stderr).toContain('scripts/vtracer-pixels/Cargo.lock: evil@0.1.0 is missing a 64-hex SHA-256 checksum');
    expect(res.stderr).toContain('Dockerfile.worker:1: ARG NODE_IMAGE must pin an @sha256:<64-hex> digest');
    expect(res.stderr).toContain('Dockerfile.worker:3: FROM ubuntu:24.04 must pin an @sha256:<64-hex> digest');
    expect(res.stderr).toContain('sdk/typescript/package.json: license must be "Apache-2.0"');
    expect(res.stderr).toContain('sdk/typescript/package.json: dependency openapi-fetch must use an exact semver pin');
  });

  it('exits 2 on malformed lockfile JSON or unsupported lockfileVersion', () => {
    const dir = createFixtureWorkspace({
      lockfile: { name: 'fixture-app', lockfileVersion: 2, packages: {} },
    });
    const res = runGuard(dir);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain('GuardInputError: only lockfileVersion 3 is supported');
  });

  it('closes adversarial bypasses across npm ports/links/duplicates/optionalDependencies, allowlist/exception copyleft, Python hashes/wildcards, Cargo, and Dockerfile stages', () => {
    const dir = createFixtureWorkspace({
      packageJson: {
        name: 'fixture-app',
        version: '1.0.0',
        dependencies: { alpha: '^1.0.0' },
        devDependencies: { 'openapi-fetch': '0.17.0', 'dev-helper': '^2.0.0' },
        optionalDependencies: { 'opt-only': '^1.0.0' },
      },
      lockfile: {
        name: 'fixture-app',
        lockfileVersion: 3,
        packages: {
          '': {
            dependencies: { alpha: '^1.0.0' },
            devDependencies: { 'openapi-fetch': '0.17.0', 'dev-helper': '^2.0.0' },
          },
          'node_modules/alpha': {
            version: '1.0.0',
            resolved: 'https://registry.npmjs.org:8443/alpha/-/alpha-1.0.0.tgz',
            integrity: VALID_SHA512,
            license: 'MIT',
          },
          'node_modules/evil-link': {
            link: true,
            resolved: 'file:../../evil',
          },
          'node_modules/openapi-fetch': {
            version: '0.17.0',
            resolved: 'https://registry.npmjs.org/openapi-fetch/-/openapi-fetch-0.17.0.tgz',
            integrity: VALID_SHA512,
            dev: true,
            license: 'MIT',
          },
          'node_modules/dev-helper': {
            version: '2.0.0',
            resolved: 'https://registry.npmjs.org/dev-helper/-/dev-helper-2.0.0.tgz',
            integrity: VALID_SHA512,
            dev: true,
            license: 'MIT',
          },
          'node_modules/nested/node_modules/dev-helper': {
            version: '2.0.0',
            resolved: 'https://registry.npmjs.org/dev-helper/-/dev-helper-2.0.0.tgz',
            integrity: VALID_SHA512,
            dev: true,
            license: 'GPL-3.0-only',
          },
        },
      },
      allowlist: {
        allowed: ['MIT', 'Apache-2.0'],
        exceptions: {},
        devAllowed: ['LGPL-3.0-only OR AGPL-3.0-only'],
        devExceptions: {
          'openapi-fetch@0.17.0': { license: 'AGPL-3.0-only', reason: 'should be blocked' },
        },
      },
      pyGenReq: `httpx2==2.* --hash=sha256:${VALID_SHA256}\n`,
      pySharpReq: `meson==1.12.1 --hash=sha256:${VALID_SHA256} --hash=md5:deadbeef\n`,
      vtracerCargoLock: 'version = 4\n\n[[package]]\nname = "local-only"\nversion = "0.1.0"\n',
      vtracerPinnedCargoLock: 'version = 4\n\n[[package]]\nname = "local-vtracer"\nversion = "0.1.0"\n',
      oxipngPinnedCargoLock: 'version = 4\n\n[[package]]\nname = "local-oxipng"\nversion = "0.1.0"\n',
      dockerfileWeb: 'FROM ubuntu AS ubuntu\n',
      dockerfileWorker: `FROM node:24@sha256:${VALID_SHA256} AS base\nCOPY --from=evil/img:latest /a /b\n`,
    });

    const res = runGuard(dir);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('root optionalDependencies.opt-only');
    expect(res.stderr).toContain('node_modules/alpha": resolved URL must use https://registry.npmjs.org/*.tgz without port, query, or credentials');
    expect(res.stderr).toContain('node_modules/evil-link": link/workspace entries are not allowed');
    expect(res.stderr).toContain('dev dependency dev-helper@2.0.0: conflicting licences in package-lock.json');
    expect(res.stderr).toContain('permits forbidden copyleft licence "LGPL-3.0-only OR AGPL-3.0-only" (AGPL-3.0-only)');
    expect(res.stderr).toContain('devException "openapi-fetch@0.17.0" permits forbidden copyleft licence "AGPL-3.0-only"');
    expect(res.stderr).toContain('requirement must use exact == pin without wildcards');
    expect(res.stderr).toContain('meson==1.12.1 has invalid hash or trailing token "--hash=md5:deadbeef"');
    expect(res.stderr).toContain('Cargo.lock files contain zero external crates.io packages with checksums');
    expect(res.stderr).toContain('Dockerfile.web:1: FROM ubuntu must pin an @sha256:<64-hex> digest');
    expect(res.stderr).toContain('Dockerfile.worker:2: COPY --from evil/img:latest must pin an @sha256:<64-hex> digest');
  });

  it('audits *.Cargo.lock.pinned files including dynamically discovered ones and rejects missing checksums or non-crates.io sources', () => {
    const dir = createFixtureWorkspace({
      vtracerPinnedCargoLock:
        'version = 4\n\n[[package]]\nname = "bad-source"\nversion = "1.0.0"\nsource = "git+https://evil.example/repo.git"\nchecksum = "' +
        VALID_SHA256 +
        '"\n',
      extraCargoLockFiles: {
        'scripts/new-tool/tool.Cargo.lock.pinned':
          'version = 4\n\n[[package]]\nname = "no-checksum"\nversion = "0.2.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n',
      },
    });
    const res = runGuard(dir);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('scripts/vtracer-notices/upstream/Cargo.lock.pinned: bad-source@1.0.0 uses disallowed source');
    expect(res.stderr).toContain('scripts/new-tool/tool.Cargo.lock.pinned: no-checksum@0.2.0 is missing a 64-hex SHA-256 checksum');
  });

  it('fails closed when a Cargo lockfile under a discovery root is a symlink', () => {
    const dir = createFixtureWorkspace();
    const target = path.join(dir, 'outside.lock');
    writeFileEnsureDir(target, 'version = 4\n');
    const linkPath = path.join(dir, 'scripts/symlinked/Cargo.lock.pinned');
    fs.mkdirSync(path.dirname(linkPath), { recursive: true });
    fs.symlinkSync(target, linkPath);

    const res = runGuard(dir);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain('scripts/symlinked/Cargo.lock.pinned: Cargo lockfile must not be a symlink');
  });

  describe('the lockfile of docs-site/ (the project page build)', () => {
    const docsPackageJson = { name: 'fixture-docs', version: '0.0.1', dependencies: { astro: '7.4.7' }, devDependencies: { esbuild: '0.28.2' } };
    const docsLockfile = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
      name: 'fixture-docs',
      lockfileVersion: 3,
      packages: {
        '': { name: 'fixture-docs', version: '0.0.1', dependencies: { astro: '7.4.7' }, devDependencies: { esbuild: '0.28.2' } },
        'node_modules/astro': { version: '7.4.7', resolved: 'https://registry.npmjs.org/astro/-/astro-7.4.7.tgz', integrity: VALID_SHA512, license: 'MIT' },
        'node_modules/esbuild': { version: '0.28.2', resolved: 'https://registry.npmjs.org/esbuild/-/esbuild-0.28.2.tgz', integrity: VALID_SHA512, dev: true, license: 'MIT' },
        ...overrides,
      },
    });

    it('audits it with the rules of the root lockfile and counts its entries', () => {
      const dir = createFixtureWorkspace({ docsSitePackageJson: docsPackageJson, docsSiteLockfile: docsLockfile() });
      const res = runGuard(dir);
      expect(res.stderr).toBe('');
      expect(res.status).toBe(0);
      expect(res.stdout).toContain('5 npm entries (3 dev), 2 Python hash pins');
    });

    it('refuses a package that does not resolve from the npm registry or has no sha512 digest', () => {
      const dir = createFixtureWorkspace({
        docsSitePackageJson: docsPackageJson,
        docsSiteLockfile: docsLockfile({
          'node_modules/astro': { version: '7.4.7', resolved: 'https://evil.example.org/astro.tgz', integrity: 'sha1-deadbeef', license: 'MIT' },
        }),
      });
      const res = runGuard(dir);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('docs-site/package-lock.json "node_modules/astro": resolved URL must use https://registry.npmjs.org/');
      expect(res.stderr).toContain('docs-site/package-lock.json "node_modules/astro": missing or non-sha512 integrity digest');
    });

    it('refuses drift between docs-site/package.json and its lockfile', () => {
      const dir = createFixtureWorkspace({
        docsSitePackageJson: { ...docsPackageJson, dependencies: { astro: '7.5.0' } },
        docsSiteLockfile: docsLockfile(),
      });
      const res = runGuard(dir);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('docs-site/package-lock.json root dependencies.astro (7.4.7) differs from package.json (7.5.0)');
    });

    it('applies the dev dependency licence list to its dev packages', () => {
      const dir = createFixtureWorkspace({
        docsSitePackageJson: docsPackageJson,
        docsSiteLockfile: docsLockfile({
          'node_modules/esbuild': { version: '0.28.2', resolved: 'https://registry.npmjs.org/esbuild/-/esbuild-0.28.2.tgz', integrity: VALID_SHA512, dev: true, license: 'WTFPL' },
        }),
      });
      const res = runGuard(dir);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('dev dependency esbuild@0.28.2: licence "WTFPL" is not allowed');
    });

    it('fails closed when docs-site/package.json has no lockfile next to it', () => {
      const dir = createFixtureWorkspace({ docsSitePackageJson: docsPackageJson });
      const res = runGuard(dir);
      expect(res.status).toBe(2);
      expect(res.stderr).toContain('docs-site/package-lock.json');
    });
  });
});
