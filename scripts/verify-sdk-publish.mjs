#!/usr/bin/env node
/**
 * Verifies version synchronization and npm/PyPI publish metadata invariants across:
 *   - sdk/typescript/package.json                 (filefairy-sdk on npm)
 *   - sdk/cli/package.json                        (filefairy-cli on npm)
 *   - sdk/python/pyproject.toml                   (filefairy-sdk on PyPI)
 *   - sdk/python/filefairy/__init__.py
 *   - packages/filefairy-archive/package.json     (filefairy-archive on npm)
 *   - packages/filefairy-format-signatures/package.json (filefairy-format-signatures on npm)
 *   - packages/filefairy-mcp/package.json        (filefairy-mcp on npm)
 *   - packages/filefairy-subtitles/package.json   (filefairy-subtitles on npm)
 *
 * Usage:
 *   node scripts/verify-sdk-publish.mjs [--tag <sdk-vX.Y.Z|packages-vX.Y.Z|refs/tags/...>]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const EXPECTED_REPO_GIT_URL = 'git+https://github.com/AquilaXk/filefairy.git';
const EXPECTED_REPO_WEB_URL = 'https://github.com/AquilaXk/filefairy';
const EXPECTED_NPM_REGISTRY = 'https://registry.npmjs.org/';
const SDK_TAG_PREFIX = 'sdk-v';
const PACKAGES_TAG_PREFIX = 'packages-v';
const TARGET_NODE_LTS_FLOOR = [20, 0, 0];

function readJson(relPath, root = ROOT) {
  return JSON.parse(fs.readFileSync(path.join(root, relPath), 'utf8'));
}

function readText(relPath, root = ROOT) {
  return fs.readFileSync(path.join(root, relPath), 'utf8');
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function parseTagArg(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--tag') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) {
        throw new Error('--tag requires a ref or tag name');
      }
      return value;
    }
    if (argv[i].startsWith('--tag=')) {
      return argv[i].slice('--tag='.length);
    }
    throw new Error(`Unknown argument: ${argv[i]}`);
  }
  return null;
}

function compareTriples(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

function parseFloorTriple(rawVersion) {
  const match = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(rawVersion.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)];
}

/**
 * Returns true when an npm `engines.node` range supports Node 20.0.0 LTS (`>=20.0.0` or lower floor).
 * Rejects `>=24.0.0`, `>=22.0.0`, `>=20.15.0`, and malformed ranges.
 * @param {string | undefined} range
 * @returns {boolean}
 */
export function supportsNode20Lts(range) {
  if (typeof range !== 'string' || range.trim() === '') return false;
  const branches = range.split('||').map((part) => part.trim()).filter(Boolean);
  if (branches.length === 0) return false;

  for (const branch of branches) {
    const tokens = branch.split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    let branchAllowsFloor = true;

    for (const token of tokens) {
      if (token.startsWith('>=')) {
        const floor = parseFloorTriple(token.slice(2));
        if (!floor || compareTriples(floor, TARGET_NODE_LTS_FLOOR) > 0) {
          branchAllowsFloor = false;
          break;
        }
      } else if (token.startsWith('^')) {
        const floor = parseFloorTriple(token.slice(1));
        if (!floor || floor[0] !== TARGET_NODE_LTS_FLOOR[0] || compareTriples(floor, TARGET_NODE_LTS_FLOOR) > 0) {
          branchAllowsFloor = false;
          break;
        }
      } else if (token.startsWith('>')) {
        const floor = parseFloorTriple(token.slice(1));
        if (!floor || compareTriples(floor, TARGET_NODE_LTS_FLOOR) >= 0) {
          branchAllowsFloor = false;
          break;
        }
      } else if (token.startsWith('<=')) {
        const ceil = parseFloorTriple(token.slice(2));
        if (!ceil || compareTriples(TARGET_NODE_LTS_FLOOR, ceil) > 0) {
          branchAllowsFloor = false;
          break;
        }
      } else if (token.startsWith('<')) {
        const ceil = parseFloorTriple(token.slice(1));
        if (!ceil || compareTriples(TARGET_NODE_LTS_FLOOR, ceil) >= 0) {
          branchAllowsFloor = false;
          break;
        }
      } else {
        branchAllowsFloor = false;
        break;
      }
    }

    if (branchAllowsFloor) return true;
  }
  return false;
}

/**
 * Validates that `engines.node` supports Node 20 LTS (`>=20.0.0` or lower floor).
 * @param {string} manifestRel
 * @param {string | undefined} enginesNode
 * @param {string[]} errors
 */
export function checkNodeEngineSupport(manifestRel, enginesNode, errors) {
  if (!supportsNode20Lts(enginesNode)) {
    errors.push(
      `${manifestRel}: engines.node must support Node 20 LTS (e.g. ">=20.0.0"), got ${JSON.stringify(enginesNode)}`
    );
  }
}

/**
 * Validates explicit `sideEffects` declaration (`false` for libraries; `false` or `./bin/...` list for bin packages).
 * @param {string} manifestRel
 * @param {{ sideEffects?: unknown }} pkg
 * @param {{ hasBin: boolean }} expected
 * @param {string[]} errors
 */
export function checkSideEffects(manifestRel, pkg, expected, errors) {
  const { sideEffects } = pkg;
  if (!expected.hasBin) {
    if (sideEffects !== false) {
      errors.push(`${manifestRel}: library package must declare "sideEffects": false, got ${JSON.stringify(sideEffects)}`);
    }
    return;
  }
  if (sideEffects === false) return;
  if (
    !Array.isArray(sideEffects) ||
    sideEffects.length === 0 ||
    sideEffects.some((entry) => typeof entry !== 'string' || !entry.startsWith('./bin/'))
  ) {
    errors.push(
      `${manifestRel}: bin-bearing package must declare "sideEffects": false or an explicit ["./bin/..."] array, got ${JSON.stringify(sideEffects)}`
    );
  }
}

/**
 * Validates Keep a Changelog structure and a non-empty bulleted section for `version`.
 * @param {string} relDir
 * @param {string | undefined} version
 * @param {string[]} errors
 * @param {string} [root]
 */
export function checkChangelog(relDir, version, errors, root = ROOT) {
  const changelogRel = path.posix.join(relDir, 'CHANGELOG.md');
  const changelogAbs = path.join(root, relDir, 'CHANGELOG.md');
  if (!fs.existsSync(changelogAbs)) {
    errors.push(`${changelogRel}: missing CHANGELOG.md`);
    return;
  }
  const text = fs.readFileSync(changelogAbs, 'utf8');
  if (text.trim().length === 0) {
    errors.push(`${changelogRel}: CHANGELOG.md must not be empty`);
    return;
  }
  if (!/^## \[Unreleased\]\s*$/m.test(text)) {
    errors.push(`${changelogRel}: missing "## [Unreleased]" heading`);
  }
  if (typeof version !== 'string' || !SEMVER_RE.test(version)) return;

  const headingRe = new RegExp(`^## \\[${escapeRegExp(version)}\\] - \\d{4}-\\d{2}-\\d{2}\\s*$`, 'm');
  const match = headingRe.exec(text);
  if (!match) {
    errors.push(`${changelogRel}: missing "## [${version}] - YYYY-MM-DD" section for current version`);
    return;
  }
  const afterHeading = text.slice(match.index + match[0].length);
  const nextHeadingIdx = afterHeading.search(/^## \[/m);
  const sectionBody = nextHeadingIdx === -1 ? afterHeading : afterHeading.slice(0, nextHeadingIdx);
  if (!/^- \S/m.test(sectionBody)) {
    errors.push(`${changelogRel}: section "## [${version}]" must contain at least one "- " bullet item`);
  }
}

function checkNpmPackage(relDir, expected, errors, root = ROOT) {
  const manifestRel = path.posix.join(relDir, 'package.json');
  const pkg = readJson(manifestRel, root);

  if (pkg.name !== expected.name) {
    errors.push(`${manifestRel}: expected name "${expected.name}", got ${JSON.stringify(pkg.name)}`);
  }
  if (typeof pkg.version !== 'string' || !SEMVER_RE.test(pkg.version)) {
    errors.push(`${manifestRel}: invalid semver version ${JSON.stringify(pkg.version)}`);
  }
  if (pkg.license !== 'Apache-2.0') {
    errors.push(`${manifestRel}: expected license "Apache-2.0", got ${JSON.stringify(pkg.license)}`);
  }
  if (pkg.private === true) {
    errors.push(`${manifestRel}: publishable package must not set private=true`);
  }
  checkNodeEngineSupport(manifestRel, pkg.engines?.node, errors);
  checkSideEffects(manifestRel, pkg, expected, errors);

  if (!Array.isArray(pkg.files)) {
    errors.push(`${manifestRel}: missing "files" allowlist`);
  } else {
    for (const required of expected.requiredFiles) {
      if (!pkg.files.includes(required)) {
        errors.push(`${manifestRel}: "files" must include ${JSON.stringify(required)}`);
      }
    }
  }
  for (const requiredStatic of expected.requiredStaticPaths) {
    const target = path.join(root, relDir, requiredStatic);
    if (!fs.existsSync(target)) {
      errors.push(`${relDir}/${requiredStatic}: missing required file for publishing`);
    }
  }
  checkChangelog(relDir, pkg.version, errors, root);

  const publishConfig = pkg.publishConfig ?? {};
  if (publishConfig.access !== 'public') {
    errors.push(`${manifestRel}: publishConfig.access must be "public"`);
  }
  if (publishConfig.provenance !== true) {
    errors.push(`${manifestRel}: publishConfig.provenance must be true`);
  }
  if (publishConfig.registry !== EXPECTED_NPM_REGISTRY) {
    errors.push(`${manifestRel}: publishConfig.registry must be "${EXPECTED_NPM_REGISTRY}"`);
  }
  const repo = pkg.repository ?? {};
  if (repo.type !== 'git' || repo.url !== EXPECTED_REPO_GIT_URL || repo.directory !== relDir) {
    errors.push(
      `${manifestRel}: repository must be { type: "git", url: "${EXPECTED_REPO_GIT_URL}", directory: "${relDir}" }`
    );
  }
  if (expected.forbidDependencies && pkg.dependencies !== undefined) {
    errors.push(`${manifestRel}: must declare zero runtime dependencies`);
  }
  return pkg.version;
}

function checkPythonPackage(errors, root = ROOT) {
  const pyprojectRel = 'sdk/python/pyproject.toml';
  const initRel = 'sdk/python/filefairy/__init__.py';
  const pyproject = readText(pyprojectRel, root);
  const initPy = readText(initRel, root);

  const nameMatch = /^name\s*=\s*"([^"]+)"/m.exec(pyproject);
  if (nameMatch?.[1] !== 'filefairy-sdk') {
    errors.push(`${pyprojectRel}: expected name "filefairy-sdk", got ${JSON.stringify(nameMatch?.[1])}`);
  }
  const versionMatch = /^version\s*=\s*"([^"]+)"/m.exec(pyproject);
  const pyVersion = versionMatch?.[1];
  if (!pyVersion || !SEMVER_RE.test(pyVersion)) {
    errors.push(`${pyprojectRel}: invalid or missing version`);
  }
  const initVersionMatch = /^__version__\s*=\s*"([^"]+)"/m.exec(initPy);
  const initVersion = initVersionMatch?.[1];
  if (!initVersion || initVersion !== pyVersion) {
    errors.push(`${initRel}: __version__ (${JSON.stringify(initVersion)}) must match ${pyprojectRel} (${JSON.stringify(pyVersion)})`);
  }
  if (!pyproject.includes('License :: OSI Approved :: Apache Software License')) {
    errors.push(`${pyprojectRel}: missing Apache Software License classifier`);
  }
  if (!pyproject.includes(`Repository = "${EXPECTED_REPO_WEB_URL}"`)) {
    errors.push(`${pyprojectRel}: [project.urls] Repository must be "${EXPECTED_REPO_WEB_URL}"`);
  }
  for (const requiredPath of [
    'sdk/python/README.md',
    'sdk/python/CHANGELOG.md',
    'sdk/python/LICENSE',
    'sdk/python/filefairy/py.typed',
  ]) {
    if (!fs.existsSync(path.join(root, requiredPath))) {
      errors.push(`${requiredPath}: missing required file for PyPI distribution`);
    }
  }
  if (fs.existsSync(path.join(root, 'sdk/python/CHANGELOG.md'))) {
    checkChangelog('sdk/python', pyVersion, errors, root);
  }
  return pyVersion;
}

/**
 * Verifies version sync and publish metadata across all SDK and feature packages.
 * @param {string | null} [tagArg]
 * @param {string} [root]
 */
export function verifySdkPublishMetadata(tagArg = null, root = ROOT) {
  const errors = [];
  const tsVersion = checkNpmPackage(
    'sdk/typescript',
    {
      name: 'filefairy-sdk',
      requiredFiles: ['dist', 'README.md', 'CHANGELOG.md', 'LICENSE'],
      requiredStaticPaths: ['README.md', 'CHANGELOG.md', 'LICENSE'],
      forbidDependencies: false,
      hasBin: false,
    },
    errors,
    root
  );
  const cliVersion = checkNpmPackage(
    'sdk/cli',
    {
      name: 'filefairy-cli',
      requiredFiles: ['bin', 'src', 'README.md', 'CHANGELOG.md', 'LICENSE'],
      requiredStaticPaths: ['bin/filefairy.mjs', 'src/cli.mjs', 'README.md', 'CHANGELOG.md', 'LICENSE'],
      forbidDependencies: true,
      hasBin: true,
    },
    errors,
    root
  );
  const pyVersion = checkPythonPackage(errors, root);

  const archiveVersion = checkNpmPackage(
    'packages/filefairy-archive',
    {
      name: 'filefairy-archive',
      requiredFiles: ['dist', 'README.md', 'CHANGELOG.md', 'LICENSE', 'NOTICE'],
      requiredStaticPaths: ['README.md', 'CHANGELOG.md', 'LICENSE', 'NOTICE'],
      forbidDependencies: false,
      hasBin: false,
    },
    errors,
    root
  );
  const signaturesVersion = checkNpmPackage(
    'packages/filefairy-format-signatures',
    {
      name: 'filefairy-format-signatures',
      requiredFiles: ['dist', 'README.md', 'CHANGELOG.md', 'LICENSE'],
      requiredStaticPaths: ['README.md', 'CHANGELOG.md', 'LICENSE'],
      forbidDependencies: true,
      hasBin: false,
    },
    errors,
    root
  );
  const mcpVersion = checkNpmPackage(
    'packages/filefairy-mcp',
    {
      name: 'filefairy-mcp',
      requiredFiles: ['bin', 'dist', 'README.md', 'CHANGELOG.md', 'LICENSE'],
      requiredStaticPaths: ['bin/filefairy-mcp.mjs', 'README.md', 'CHANGELOG.md', 'LICENSE'],
      forbidDependencies: true,
      hasBin: true,
    },
    errors,
    root
  );
  const subtitlesVersion = checkNpmPackage(
    'packages/filefairy-subtitles',
    {
      name: 'filefairy-subtitles',
      requiredFiles: ['dist', 'README.md', 'CHANGELOG.md', 'LICENSE'],
      requiredStaticPaths: ['README.md', 'CHANGELOG.md', 'LICENSE'],
      forbidDependencies: true,
      hasBin: false,
    },
    errors,
    root
  );

  const versions = new Map([
    ['sdk/typescript/package.json', tsVersion],
    ['sdk/cli/package.json', cliVersion],
    ['sdk/python/pyproject.toml', pyVersion],
  ]);
  const distinct = new Set([...versions.values()].filter(Boolean));
  if (distinct.size !== 1) {
    const detail = [...versions.entries()].map(([file, ver]) => `${file}=${String(ver)}`).join(', ');
    errors.push(`SDK package versions are out of sync: ${detail}`);
  }

  const featureVersions = new Map([
    ['packages/filefairy-archive/package.json', archiveVersion],
    ['packages/filefairy-format-signatures/package.json', signaturesVersion],
    ['packages/filefairy-mcp/package.json', mcpVersion],
    ['packages/filefairy-subtitles/package.json', subtitlesVersion],
  ]);
  const distinctFeature = new Set([...featureVersions.values()].filter(Boolean));
  const syncedFeatureVersion = distinctFeature.size === 1 ? [...distinctFeature][0] : null;

  const syncedVersion = distinct.size === 1 ? [...distinct][0] : null;
  if (tagArg !== null) {
    const normalizedTag = tagArg.startsWith('refs/tags/') ? tagArg.slice('refs/tags/'.length) : tagArg;
    if (normalizedTag.startsWith(SDK_TAG_PREFIX)) {
      const tagVersion = normalizedTag.slice(SDK_TAG_PREFIX.length);
      if (!SEMVER_RE.test(tagVersion)) {
        errors.push(`Release tag "${normalizedTag}" does not contain a valid semver version`);
      } else if (syncedVersion && tagVersion !== syncedVersion) {
        errors.push(`Release tag version (${tagVersion}) does not match SDK package version (${syncedVersion})`);
      }
    } else if (normalizedTag.startsWith(PACKAGES_TAG_PREFIX)) {
      const tagVersion = normalizedTag.slice(PACKAGES_TAG_PREFIX.length);
      if (!SEMVER_RE.test(tagVersion)) {
        errors.push(`Release tag "${normalizedTag}" does not contain a valid semver version`);
      } else {
        for (const [file, ver] of featureVersions.entries()) {
          if (ver && ver !== tagVersion) {
            errors.push(`Release tag version (${tagVersion}) does not match ${file} (${ver})`);
          }
        }
      }
    } else {
      errors.push(`Release tag "${normalizedTag}" must start with "${SDK_TAG_PREFIX}" or "${PACKAGES_TAG_PREFIX}"`);
    }
  }

  return {
    ok: errors.length === 0,
    version: syncedVersion,
    featurePackagesVersion: syncedFeatureVersion,
    errors,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const tagArg = parseTagArg(process.argv.slice(2));
    const result = verifySdkPublishMetadata(tagArg);
    if (!result.ok) {
      for (const err of result.errors) console.error(`verify-sdk-publish: ${err}`);
      process.exitCode = 1;
    } else {
      console.log(
        `verify-sdk-publish: ok (version=${result.version}, featurePackagesVersion=${result.featurePackagesVersion ?? 'mixed'}, ` +
          'packages=filefairy-sdk[npm], filefairy-cli[npm], filefairy-sdk[PyPI], filefairy-archive[npm], filefairy-format-signatures[npm], filefairy-mcp[npm], filefairy-subtitles[npm])'
      );
    }
  } catch (err) {
    console.error(`verify-sdk-publish: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 2;
  }
}
