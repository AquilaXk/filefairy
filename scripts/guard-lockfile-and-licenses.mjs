#!/usr/bin/env node
/**
 * Audits lockfile supply-chain integrity (the root lockfile and, when it exists, the one of the
 * docs-site/ project page build), dev dependency licences, Python hash pins, Cargo lockfile
 * checksums, Dockerfile base image digests, and SDK manifest pins.
 *
 *   node scripts/guard-lockfile-and-licenses.mjs [--root <dir>]
 *
 * Exit codes: 0 ok, 1 policy failure, 2 malformed input.
 */
import node_fs from 'node:fs';
import node_path from 'node:path';
import node_url from 'node:url';
import {
  EXCEPTION_KEY_PATTERN,
  MAX_ALLOWED_LICENSES,
  MAX_ALLOWLIST_BYTES,
  MAX_EXCEPTIONS,
  MAX_LOCKFILE_BYTES,
  MAX_PACKAGES,
  NODE_MODULES_SEGMENT,
  PACKAGE_NAME_PATTERN,
  SUPPORTED_LOCKFILE_VERSION,
  SpdxError,
  compareCodeUnits,
  evaluateSpdx,
  readBoundedJson,
} from './lib/spdx-policy.mjs';

const EXIT_OK = 0;
const EXIT_POLICY_FAILURE = 1;
const EXIT_MALFORMED_INPUT = 2;

const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const MAX_TEXT_FILE_BYTES = 4 * 1024 * 1024;
const ALLOWED_NPM_HOST = 'registry.npmjs.org';
const ALLOWED_CARGO_REGISTRY = 'registry+https://github.com/rust-lang/crates.io-index';

const SHA512_INTEGRITY_PATTERN = /^sha512-[A-Za-z0-9+/]+={0,2}$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const IMAGE_DIGEST_PATTERN = /@sha256:[0-9a-f]{64}$/;
const EXACT_SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const FORBIDDEN_ALLOWLIST_PATTERN = /(?:^|[-/])(?:A?GPL|SSPL|BUSL|EUPL|CPAL|Commons-Clause)/i;
const PERMITTED_ALLOWLIST_LGPL = new Set(['LGPL-3.0', 'LGPL-3.0-only', 'LGPL-3.0-or-later']);
const PERMITTED_DEV_EXCEPTION_LGPL = new Set([
  'LGPL-2.1',
  'LGPL-2.1-only',
  'LGPL-2.1-or-later',
  ...PERMITTED_ALLOWLIST_LGPL,
]);
const PYTHON_REQ_SPEC_PATTERN = /^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[A-Za-z0-9._,-]+\])?==([^\s;\\*]+)(?:\s*;\s*[^\\]+?)?$/;
const PYTHON_SHA256_HASH_TOKEN = /^--hash=sha256:([0-9a-f]{64})$/;
const PYTHON_FORBIDDEN_DIRECTIVE = /(?:^|\s)(?:-e\s|--editable\b|--index-url\b|--extra-index-url\b|--find-links\b|https?:\/\/|git\+|file:|@\s*https?:)/i;

const PYTHON_REQUIREMENT_FILES = [
  'sdk/python/generator-requirements.txt',
  'docker/sharp-libvips/requirements.txt',
];
const CARGO_LOCK_FILES = [
  'scripts/vtracer-pixels/Cargo.lock',
  'scripts/quantizr-pixels/Cargo.lock',
  'scripts/vtracer-notices/upstream/Cargo.lock.pinned',
  'scripts/oxipng-notices/upstream/Cargo.lock.pinned',
];
const CARGO_DISCOVERY_ROOTS = ['scripts', 'native', 'docker'];
const CARGO_LOCK_NAME_PATTERN = /^(?:.+\.)?Cargo\.lock(?:\.pinned)?$/;
const MAX_CARGO_DISCOVERY_DEPTH = 6;
const MAX_CARGO_DISCOVERY_FILES = 64;
const DOCKERFILES = ['Dockerfile.web', 'Dockerfile.worker'];
/** The project page build has its own npm manifest and lockfile; it is audited when its package.json exists. */
const DOCS_SITE_DIR = 'docs-site';

class GuardInputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'GuardInputError';
  }
}

function parseArgs(argv) {
  const defaultRoot = node_path.resolve(node_path.dirname(node_url.fileURLToPath(import.meta.url)), '..');
  let root = defaultRoot;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg !== '--root') throw new GuardInputError(`unknown argument "${arg}"`);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) throw new GuardInputError('--root requires a directory path');
    root = node_path.resolve(next);
    i += 1;
  }
  return { root };
}

function readBoundedText(file, label) {
  let size;
  try {
    size = node_fs.statSync(file).size;
  } catch (err) {
    throw new GuardInputError(`cannot read ${label} ${file}: ${err.message}`);
  }
  if (size > MAX_TEXT_FILE_BYTES) throw new GuardInputError(`${label} exceeds ${MAX_TEXT_FILE_BYTES} bytes`);
  return node_fs.readFileSync(file, 'utf8');
}

function parseExceptionMap(rawMap, label) {
  if (rawMap === undefined) return new Map();
  if (rawMap === null || typeof rawMap !== 'object' || Array.isArray(rawMap)) {
    throw new GuardInputError(`"${label}" must be an object keyed by name@version`);
  }
  const keys = Object.keys(rawMap);
  if (keys.length > MAX_EXCEPTIONS) throw new GuardInputError(`"${label}" has too many entries`);
  const parsed = new Map();
  for (const key of keys) {
    const val = rawMap[key];
    if (!EXCEPTION_KEY_PATTERN.test(key)) throw new GuardInputError(`${label} key "${key}" must be exact name@version`);
    if (val === null || typeof val !== 'object' || typeof val.reason !== 'string' || val.reason.trim() === '') {
      throw new GuardInputError(`${label} "${key}" needs a non-empty reason`);
    }
    if (typeof val.license !== 'string' || val.license.trim() === '') {
      throw new GuardInputError(`${label} "${key}" needs a non-empty license`);
    }
    parsed.set(key, { license: val.license.trim(), reason: val.reason.trim() });
  }
  return parsed;
}

function findForbiddenCopyleftToken(spdxText, permittedLgpl) {
  const tokens = spdxText.split(/[\s()]+/).filter(Boolean);
  for (const token of tokens) {
    if (token === 'AND' || token === 'OR' || token === 'WITH') continue;
    if (FORBIDDEN_ALLOWLIST_PATTERN.test(token) && !permittedLgpl.has(token)) {
      return token;
    }
  }
  return null;
}

function readAllowlistPolicy(root, failures) {
  const allowPath = node_path.join(root, 'licenses.allow.json');
  const raw = readBoundedJson(allowPath, MAX_ALLOWLIST_BYTES, GuardInputError, 'allowlist');
  if (raw === null || typeof raw !== 'object' || !Array.isArray(raw.allowed)) {
    throw new GuardInputError('allowlist needs an "allowed" array');
  }
  const devAllowedList = raw.devAllowed ?? [];
  if (!Array.isArray(devAllowedList)) throw new GuardInputError('"devAllowed" must be an array');
  if (raw.allowed.length + devAllowedList.length > MAX_ALLOWED_LICENSES) {
    throw new GuardInputError('allowlist has too many licences');
  }

  const devAllowed = new Set();
  for (const lic of [...raw.allowed, ...devAllowedList]) {
    if (typeof lic !== 'string' || lic.trim() === '') throw new GuardInputError('allowlist licences must be non-empty strings');
    const trimmed = lic.trim();
    const forbidden = findForbiddenCopyleftToken(trimmed, PERMITTED_ALLOWLIST_LGPL);
    if (forbidden !== null) {
      failures.push(`licenses.allow.json permits forbidden copyleft licence "${trimmed}" (${forbidden})`);
    }
    devAllowed.add(trimmed);
  }
  const prodExceptions = parseExceptionMap(raw.exceptions, 'exceptions');
  for (const [id, entry] of prodExceptions) {
    const forbidden = findForbiddenCopyleftToken(entry.license, PERMITTED_ALLOWLIST_LGPL);
    if (forbidden !== null) {
      failures.push(`licenses.allow.json exception "${id}" permits forbidden copyleft licence "${entry.license}" (${forbidden})`);
    }
  }
  const devExceptions = parseExceptionMap(raw.devExceptions, 'devExceptions');
  for (const [id, entry] of devExceptions) {
    const forbidden = findForbiddenCopyleftToken(entry.license, PERMITTED_DEV_EXCEPTION_LGPL);
    if (forbidden !== null) {
      failures.push(`licenses.allow.json devException "${id}" permits forbidden copyleft licence "${entry.license}" (${forbidden})`);
    }
  }
  return { devAllowed, devExceptions };
}

function compareDependencyMaps(lockLabel, section, pkgMap, lockMap, failures) {
  const pkgEntries = Object.entries(pkgMap ?? {}).sort(([a], [b]) => compareCodeUnits(a, b));
  const lockObj = lockMap ?? {};
  for (const [name, spec] of pkgEntries) {
    if (lockObj[name] !== spec) {
      failures.push(`${lockLabel} root ${section}.${name} (${String(lockObj[name])}) differs from package.json (${String(spec)})`);
    }
  }
  for (const name of Object.keys(lockObj).sort(compareCodeUnits)) {
    if (!(name in (pkgMap ?? {}))) {
      failures.push(`${lockLabel} root ${section}.${name} is missing from package.json`);
    }
  }
}

function checkResolvedUrl(lockLabel, key, resolved, failures) {
  if (typeof resolved !== 'string' || resolved.trim() === '') {
    failures.push(`${lockLabel} "${key}": missing resolved URL`);
    return;
  }
  let parsed;
  try {
    parsed = new URL(resolved);
  } catch {
    failures.push(`${lockLabel} "${key}": invalid resolved URL "${resolved}"`);
    return;
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.hostname !== ALLOWED_NPM_HOST ||
    parsed.port !== '' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== '' ||
    !parsed.pathname.endsWith('.tgz')
  ) {
    failures.push(`${lockLabel} "${key}": resolved URL must use https://${ALLOWED_NPM_HOST}/*.tgz without port, query, or credentials`);
  }
}

function checkDevLicense(devPkg, allowlist, failures) {
  const exception = allowlist.devExceptions.get(devPkg.id);
  if (exception !== undefined) {
    if (devPkg.license !== null && devPkg.license !== exception.license) {
      failures.push(`dev dependency ${devPkg.id}: devException names "${exception.license}" but lockfile says "${devPkg.license}"`);
    }
    return;
  }
  if (devPkg.license === null) {
    failures.push(`dev dependency ${devPkg.id}: missing licence in lockfile and no devException in licenses.allow.json`);
    return;
  }
  try {
    if (!evaluateSpdx(devPkg.license, allowlist.devAllowed)) {
      failures.push(`dev dependency ${devPkg.id}: licence "${devPkg.license}" is not allowed`);
    }
  } catch (err) {
    if (!(err instanceof SpdxError)) throw err;
    failures.push(`dev dependency ${devPkg.id}: unparseable licence "${devPkg.license}" (${err.message})`);
  }
}

const WORKSPACE_DIR_PATTERN = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;

/** Reads the root package.json workspaces (only `packages/*` and exact safe relative directories) into name -> manifest data. */
function loadWorkspacePackages(root, rootPkg) {
  const rawWorkspaces = rootPkg.workspaces;
  if (rawWorkspaces === undefined) return new Map();
  const patterns = Array.isArray(rawWorkspaces)
    ? rawWorkspaces
    : rawWorkspaces !== null && typeof rawWorkspaces === 'object' && Array.isArray(rawWorkspaces.packages)
      ? rawWorkspaces.packages
      : null;
  if (patterns === null) throw new GuardInputError('package.json "workspaces" must be an array or an object with a packages array');

  const byName = new Map();
  const seenDirs = new Set();
  const register = (dir) => {
    if (seenDirs.has(dir)) return;
    const manifestRel = `${dir}/package.json`;
    const manifestAbs = node_path.join(root, manifestRel);
    if (!node_fs.existsSync(manifestAbs)) return;
    seenDirs.add(dir);
    const manifest = readBoundedJson(manifestAbs, MAX_MANIFEST_BYTES, GuardInputError, manifestRel);
    if (typeof manifest.name !== 'string' || !PACKAGE_NAME_PATTERN.test(manifest.name)) {
      throw new GuardInputError(`${manifestRel}: workspace package has an invalid name`);
    }
    if (typeof manifest.version !== 'string' || manifest.version === '') {
      throw new GuardInputError(`${manifestRel}: workspace package has no version`);
    }
    if (byName.has(manifest.name)) {
      throw new GuardInputError(`${manifestRel}: duplicate workspace package name "${manifest.name}"`);
    }
    byName.set(manifest.name, { dir, manifestRel, manifest });
  };

  for (const pattern of patterns) {
    if (typeof pattern !== 'string' || pattern.trim() === '') {
      throw new GuardInputError('package.json "workspaces" entries must be non-empty strings');
    }
    if (pattern === 'packages/*') {
      const packagesDir = node_path.join(root, 'packages');
      if (!node_fs.existsSync(packagesDir)) continue;
      for (const entry of node_fs.readdirSync(packagesDir, { withFileTypes: true })) {
        if (entry.isDirectory()) register(`packages/${entry.name}`);
      }
      continue;
    }
    if (!WORKSPACE_DIR_PATTERN.test(pattern) || pattern.split('/').some((part) => part === '.' || part === '..')) {
      throw new GuardInputError(`unsupported package.json workspaces pattern "${pattern}"`);
    }
    register(pattern);
  }
  return byName;
}

function isAllowedWorkspaceLink(key, entry, workspacePackages) {
  if (!key.startsWith(NODE_MODULES_SEGMENT)) return false;
  const name = key.slice(NODE_MODULES_SEGMENT.length);
  if (key !== `${NODE_MODULES_SEGMENT}${name}`) return false;
  const workspace = workspacePackages.get(name);
  return workspace !== undefined && entry.resolved === workspace.dir;
}

function auditWorkspaceEntry(lockLabel, key, entry, workspacePackages, failures) {
  const workspace = [...workspacePackages.values()].find((candidate) => candidate.dir === key);
  if (workspace === undefined) {
    failures.push(`${lockLabel} "${key}": entry outside node_modules/ is not allowed`);
    return false;
  }
  if (typeof entry.version !== 'string' || entry.version !== workspace.manifest.version) {
    failures.push(
      `${lockLabel} "${key}": workspace version ${String(entry.version)} differs from ${workspace.manifestRel} (${workspace.manifest.version})`
    );
  }
  compareDependencyMaps(lockLabel, `workspace ${key} dependencies`, workspace.manifest.dependencies, entry.dependencies, failures);
  compareDependencyMaps(lockLabel, `workspace ${key} optionalDependencies`, workspace.manifest.optionalDependencies, entry.optionalDependencies, failures);
  return true;
}

/**
 * Audits one npm lockfile: manifest agreement, registry host, digests. Dev packages are collected into
 * `devPackages` (shared by every lockfile) so the licence list is applied once to all of them.
 * `dir` is '' for the root and DOCS_SITE_DIR for the project page. Root lockfiles may link workspace
 * packages declared in package.json workspaces; other links and entries outside node_modules/ stay refused.
 */
function checkNpmLockfile(root, dir, devPackages, failures) {
  const lockLabel = dir === '' ? 'package-lock.json' : `${dir}/package-lock.json`;
  const pkg = readBoundedJson(node_path.join(root, dir, 'package.json'), MAX_MANIFEST_BYTES, GuardInputError, `${dir === '' ? '' : `${dir}/`}package.json`);
  const lock = readBoundedJson(node_path.join(root, dir, 'package-lock.json'), MAX_LOCKFILE_BYTES, GuardInputError, lockLabel);

  if (lock === null || typeof lock !== 'object' || lock.lockfileVersion !== SUPPORTED_LOCKFILE_VERSION) {
    throw new GuardInputError(`${dir === '' ? '' : `${lockLabel}: `}only lockfileVersion ${SUPPORTED_LOCKFILE_VERSION} is supported`);
  }
  if (lock.packages === null || typeof lock.packages !== 'object' || Array.isArray(lock.packages)) {
    throw new GuardInputError(`${lockLabel} has no "packages" object`);
  }
  const entries = Object.entries(lock.packages);
  if (entries.length > MAX_PACKAGES) throw new GuardInputError(`${lockLabel} exceeds ${MAX_PACKAGES} packages`);

  const lockRoot = lock.packages[''];
  if (lockRoot === null || typeof lockRoot !== 'object') {
    throw new GuardInputError(`${lockLabel} is missing root entry ""`);
  }
  compareDependencyMaps(lockLabel, 'dependencies', pkg.dependencies, lockRoot.dependencies, failures);
  compareDependencyMaps(lockLabel, 'devDependencies', pkg.devDependencies, lockRoot.devDependencies, failures);
  compareDependencyMaps(lockLabel, 'optionalDependencies', pkg.optionalDependencies, lockRoot.optionalDependencies, failures);

  const workspacePackages = dir === '' ? loadWorkspacePackages(root, pkg) : new Map();
  let auditedCount = 0;

  for (const [key, entry] of entries) {
    if (key === '') continue;
    if (entry === null || typeof entry !== 'object') throw new GuardInputError(`${lockLabel} entry "${key}" is not an object`);
    if (entry.link === true) {
      if (!isAllowedWorkspaceLink(key, entry, workspacePackages)) {
        failures.push(`${lockLabel} "${key}": link/workspace entries are not allowed`);
      }
      continue;
    }
    if (!key.startsWith(NODE_MODULES_SEGMENT)) {
      if (auditWorkspaceEntry(lockLabel, key, entry, workspacePackages, failures)) auditedCount += 1;
      continue;
    }
    const name = key.slice(key.lastIndexOf(NODE_MODULES_SEGMENT) + NODE_MODULES_SEGMENT.length);
    if (!PACKAGE_NAME_PATTERN.test(name) || typeof entry.version !== 'string' || entry.version === '') {
      throw new GuardInputError(`${lockLabel} entry "${key}" has invalid name or version`);
    }
    auditedCount += 1;
    checkResolvedUrl(lockLabel, key, entry.resolved, failures);
    if (typeof entry.integrity !== 'string' || !SHA512_INTEGRITY_PATTERN.test(entry.integrity)) {
      failures.push(`${lockLabel} "${key}": missing or non-sha512 integrity digest`);
    }
    if (entry.dev === true) {
      const id = `${name}@${entry.version}`;
      const license = typeof entry.license === 'string' && entry.license.trim() !== '' ? entry.license.trim() : null;
      const existing = devPackages.get(id);
      if (existing === undefined) {
        devPackages.set(id, { id, license });
      } else if (existing.license !== license) {
        failures.push(`dev dependency ${id}: conflicting licences in ${lockLabel} ("${String(existing.license)}" vs "${String(license)}")`);
      }
    }
  }
  return { lock, auditedCount };
}

function checkDevLicenses(devPackages, allowlist, failures) {
  for (const devPkg of [...devPackages.values()].sort((a, b) => compareCodeUnits(a.id, b.id))) {
    checkDevLicense(devPkg, allowlist, failures);
  }
  for (const key of [...allowlist.devExceptions.keys()].sort(compareCodeUnits)) {
    if (!devPackages.has(key)) {
      failures.push(`stale devException ${key}: no such dev dependency in a package-lock.json`);
    }
  }
}

function joinLogicalLines(text) {
  const logical = [];
  let current = '';
  for (const rawLine of text.replace(/\r\n?/g, '\n').split('\n')) {
    const trimmed = rawLine.trim();
    if (trimmed === '' || trimmed.startsWith('#')) {
      if (current !== '') {
        logical.push(current.trim());
        current = '';
      }
      continue;
    }
    if (trimmed.endsWith('\\')) {
      current += `${trimmed.slice(0, -1)} `;
    } else {
      current += trimmed;
      logical.push(current.trim());
      current = '';
    }
  }
  if (current.trim() !== '') logical.push(current.trim());
  return logical;
}

function stripInlineComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote !== null) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '\'' || ch === '"') {
      quote = ch;
    } else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i).trim();
    }
  }
  return line.trim();
}

function validatePythonRequirementLine(relPath, rawEntry, failures) {
  const entry = stripInlineComment(rawEntry);
  if (entry === '') return false;
  if (PYTHON_FORBIDDEN_DIRECTIVE.test(entry)) {
    failures.push(`${relPath}: forbidden URL, editable install, or index override in "${entry.slice(0, 80)}"`);
    return false;
  }
  const hashIdx = entry.indexOf('--hash=');
  const specPart = (hashIdx === -1 ? entry : entry.slice(0, hashIdx)).trim();
  const pinMatch = PYTHON_REQ_SPEC_PATTERN.exec(specPart);
  if (pinMatch === null) {
    failures.push(`${relPath}: requirement must use exact == pin without wildcards: "${entry.slice(0, 80)}"`);
    return false;
  }
  if (hashIdx === -1) {
    failures.push(`${relPath}: ${pinMatch[1]}==${pinMatch[2]} is missing --hash=sha256:<64-hex>`);
    return false;
  }
  const hashTokens = entry.slice(hashIdx).trim().split(/\s+/).filter(Boolean);
  let allValid = true;
  for (const token of hashTokens) {
    if (!PYTHON_SHA256_HASH_TOKEN.test(token)) {
      failures.push(`${relPath}: ${pinMatch[1]}==${pinMatch[2]} has invalid hash or trailing token "${token.slice(0, 80)}"`);
      allValid = false;
    }
  }
  return allValid && hashTokens.length > 0;
}

function checkPythonRequirements(root, failures) {
  let pinnedTotal = 0;
  for (const relPath of PYTHON_REQUIREMENT_FILES) {
    const text = readBoundedText(node_path.join(root, relPath), relPath);
    const lines = joinLogicalLines(text);
    if (lines.length === 0) {
      failures.push(`${relPath}: contains no pinned Python requirements`);
      continue;
    }
    for (const entry of lines) {
      if (validatePythonRequirementLine(relPath, entry, failures)) {
        pinnedTotal += 1;
      }
    }
  }
  return pinnedTotal;
}

function discoverCargoLockfiles(root) {
  const discovered = new Set(CARGO_LOCK_FILES);
  const stack = [];
  for (const rel of CARGO_DISCOVERY_ROOTS) {
    const abs = node_path.join(root, rel);
    if (node_fs.existsSync(abs)) stack.push({ abs, rel, depth: 0 });
  }
  while (stack.length > 0) {
    const current = stack.pop();
    if (current.depth > MAX_CARGO_DISCOVERY_DEPTH) continue;
    let entries;
    try {
      entries = node_fs.readdirSync(current.abs, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === 'target' || entry.name === '.git') continue;
      const childRel = `${current.rel}/${entry.name}`;
      const childAbs = node_path.join(current.abs, entry.name);
      if (entry.isSymbolicLink() && CARGO_LOCK_NAME_PATTERN.test(entry.name)) {
        throw new GuardInputError(`${childRel}: Cargo lockfile must not be a symlink`);
      }
      if (entry.isDirectory()) {
        stack.push({ abs: childAbs, rel: childRel, depth: current.depth + 1 });
      } else if (entry.isFile() && CARGO_LOCK_NAME_PATTERN.test(entry.name)) {
        if (discovered.size >= MAX_CARGO_DISCOVERY_FILES) {
          throw new GuardInputError(`discovered Cargo lockfiles exceed ${MAX_CARGO_DISCOVERY_FILES}`);
        }
        discovered.add(childRel);
      }
    }
  }
  return [...discovered].sort(compareCodeUnits);
}

function checkCargoLockfiles(root, failures) {
  let externalCrates = 0;
  for (const relPath of discoverCargoLockfiles(root)) {
    const text = readBoundedText(node_path.join(root, relPath), relPath);
    const blocks = text.replace(/\r\n?/g, '\n').split(/^\[\[package\]\]\s*$/m).slice(1);
    if (blocks.length === 0) {
      failures.push(`${relPath}: contains no [[package]] entries`);
      continue;
    }
    for (const block of blocks) {
      const name = /^name = "([^"]+)"/m.exec(block)?.[1];
      const version = /^version = "([^"]+)"/m.exec(block)?.[1];
      if (!name || !version) {
        failures.push(`${relPath}: [[package]] block is missing name or version`);
        continue;
      }
      const source = /^source = "([^"]+)"/m.exec(block)?.[1];
      if (source === undefined) continue;
      externalCrates += 1;
      if (source !== ALLOWED_CARGO_REGISTRY) {
        failures.push(`${relPath}: ${name}@${version} uses disallowed source "${source}"`);
      }
      const checksum = /^checksum = "([^"]+)"/m.exec(block)?.[1];
      if (checksum === undefined || !SHA256_HEX_PATTERN.test(checksum)) {
        failures.push(`${relPath}: ${name}@${version} is missing a 64-hex SHA-256 checksum`);
      }
    }
  }
  if (externalCrates === 0) {
    failures.push('Cargo.lock files contain zero external crates.io packages with checksums');
  }
  return externalCrates;
}

function unwrapQuotes(val) {
  if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
    return val.slice(1, -1);
  }
  return val;
}

function extractArgRef(ref) {
  const braced = /^\$\{([A-Z0-9_]+)\}$/.exec(ref);
  if (braced !== null) return braced[1];
  const bare = /^\$([A-Z0-9_]+)$/.exec(ref);
  return bare === null ? null : bare[1];
}

function checkDockerImageRef(relPath, lineNumber, directive, imageRef, declaredStages, stageCount, pinnedArgs, failures) {
  const lower = imageRef.toLowerCase();
  if (directive === 'FROM' && lower === 'scratch') return 0;
  if (declaredStages.has(lower)) return 0;
  if (directive === 'COPY --from' && /^\d+$/.test(imageRef) && Number(imageRef) < stageCount) return 0;
  const argName = extractArgRef(imageRef);
  if (argName !== null) {
    if (!pinnedArgs.has(argName)) {
      failures.push(`${relPath}:${lineNumber}: ${directive} ${imageRef} references unpinned ARG ${argName}`);
    }
    return 0;
  }
  if (!IMAGE_DIGEST_PATTERN.test(imageRef)) {
    failures.push(`${relPath}:${lineNumber}: ${directive} ${imageRef} must pin an @sha256:<64-hex> digest`);
  }
  return 1;
}

function checkDockerfilePins(root, failures) {
  let checkedImages = 0;
  for (const relPath of DOCKERFILES) {
    const lines = readBoundedText(node_path.join(root, relPath), relPath).replace(/\r\n?/g, '\n').split('\n');
    const declaredStages = new Set();
    const pinnedArgs = new Set();
    let stageCount = 0;

    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx].trim();
      const argMatch = /^ARG\s+([A-Z0-9_]*IMAGE)=(.+)$/.exec(line);
      if (argMatch !== null) {
        const [, argName, argValRaw] = argMatch;
        const argVal = unwrapQuotes(argValRaw.trim());
        const refArg = extractArgRef(argVal);
        if (refArg !== null && pinnedArgs.has(refArg)) {
          pinnedArgs.add(argName);
          continue;
        }
        checkedImages += 1;
        if (!IMAGE_DIGEST_PATTERN.test(argVal)) {
          failures.push(`${relPath}:${idx + 1}: ARG ${argName} must pin an @sha256:<64-hex> digest`);
        } else {
          pinnedArgs.add(argName);
        }
        continue;
      }

      const fromMatch = /^FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?/i.exec(line);
      if (fromMatch !== null) {
        const [, imageRef, stageName] = fromMatch;
        checkedImages += checkDockerImageRef(relPath, idx + 1, 'FROM', imageRef, declaredStages, stageCount, pinnedArgs, failures);
        if (stageName !== undefined) declaredStages.add(stageName.toLowerCase());
        stageCount += 1;
        continue;
      }

      const copyFromMatch = /^COPY\b.*\s--from=(\S+)/i.exec(line);
      if (copyFromMatch !== null) {
        checkedImages += checkDockerImageRef(relPath, idx + 1, 'COPY --from', copyFromMatch[1], declaredStages, stageCount, pinnedArgs, failures);
      }
    }
  }
  return checkedImages;
}

function checkSdkManifests(root, lock, failures) {
  const tsPath = node_path.join(root, 'sdk/typescript/package.json');
  const tsPkg = readBoundedJson(tsPath, MAX_MANIFEST_BYTES, GuardInputError, 'sdk/typescript/package.json');
  if (tsPkg.license !== 'Apache-2.0') {
    failures.push(`sdk/typescript/package.json: license must be "Apache-2.0", found "${String(tsPkg.license)}"`);
  }
  const deps = tsPkg.dependencies ?? {};
  if (deps === null || typeof deps !== 'object' || Array.isArray(deps)) {
    throw new GuardInputError('sdk/typescript/package.json "dependencies" must be an object');
  }
  for (const [name, version] of Object.entries(deps).sort(([a], [b]) => compareCodeUnits(a, b))) {
    if (typeof version !== 'string' || !EXACT_SEMVER_PATTERN.test(version)) {
      failures.push(`sdk/typescript/package.json: dependency ${name} must use an exact semver pin, found "${String(version)}"`);
      continue;
    }
    const lockEntry = lock.packages[`${NODE_MODULES_SEGMENT}${name}`];
    if (!lockEntry || lockEntry.version !== version) {
      failures.push(`sdk/typescript/package.json: ${name}@${version} does not match package-lock.json (${String(lockEntry?.version)})`);
    }
  }

  const pyText = readBoundedText(node_path.join(root, 'sdk/python/pyproject.toml'), 'sdk/python/pyproject.toml');
  if (!pyText.includes('License :: OSI Approved :: Apache Software License')) {
    failures.push('sdk/python/pyproject.toml: missing Apache Software License classifier');
  }
  if (!/^requires-python\s*=\s*"[^"]+"/m.test(pyText)) {
    failures.push('sdk/python/pyproject.toml: missing requires-python pin');
  }

  const packagesDir = node_path.join(root, 'packages');
  if (node_fs.existsSync(packagesDir)) {
    const entries = node_fs
      .readdirSync(packagesDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort(compareCodeUnits);
    for (const dirName of entries) {
      const manifestRel = `packages/${dirName}/package.json`;
      const manifestAbs = node_path.join(root, manifestRel);
      if (!node_fs.existsSync(manifestAbs)) continue;
      const pkg = readBoundedJson(manifestAbs, MAX_MANIFEST_BYTES, GuardInputError, manifestRel);
      if (pkg.license !== 'Apache-2.0') {
        failures.push(`${manifestRel}: license must be "Apache-2.0", found "${String(pkg.license)}"`);
      }
      const pkgDeps = pkg.dependencies ?? {};
      if (pkgDeps === null || typeof pkgDeps !== 'object' || Array.isArray(pkgDeps)) {
        throw new GuardInputError(`${manifestRel} "dependencies" must be an object`);
      }
      for (const [name, version] of Object.entries(pkgDeps).sort(([a], [b]) => compareCodeUnits(a, b))) {
        if (typeof version !== 'string' || !EXACT_SEMVER_PATTERN.test(version)) {
          failures.push(`${manifestRel}: dependency ${name} must use an exact semver pin, found "${String(version)}"`);
          continue;
        }
        const lockEntry = lock.packages[`${NODE_MODULES_SEGMENT}${name}`];
        if (!lockEntry || lockEntry.version !== version) {
          failures.push(`${manifestRel}: ${name}@${version} does not match package-lock.json (${String(lockEntry?.version)})`);
        }
      }
    }
  }
}

function run(argv) {
  const { root } = parseArgs(argv);
  const failures = [];
  const allowlist = readAllowlistPolicy(root, failures);
  const devPackages = new Map();
  const { lock, auditedCount: rootCount } = checkNpmLockfile(root, '', devPackages, failures);
  let auditedCount = rootCount;
  if (node_fs.existsSync(node_path.join(root, DOCS_SITE_DIR, 'package.json'))) {
    auditedCount += checkNpmLockfile(root, DOCS_SITE_DIR, devPackages, failures).auditedCount;
  }
  checkDevLicenses(devPackages, allowlist, failures);
  const pythonPins = checkPythonRequirements(root, failures);
  const cargoCrates = checkCargoLockfiles(root, failures);
  const dockerImages = checkDockerfilePins(root, failures);
  checkSdkManifests(root, lock, failures);

  if (failures.length > 0) {
    const sorted = failures.sort(compareCodeUnits);
    console.error(`Lockfile and licence guard failed (${sorted.length}):`);
    for (const item of sorted) console.error(`  - ${item}`);
    return EXIT_POLICY_FAILURE;
  }

  console.log(
    `Lockfile and licence guard passed: ${auditedCount} npm entries (${devPackages.size} dev), ` +
      `${pythonPins} Python hash pins, ${cargoCrates} Cargo crates, ${dockerImages} Dockerfile image digests.`
  );
  return EXIT_OK;
}

try {
  process.exitCode = run(process.argv.slice(2));
} catch (err) {
  if (!(err instanceof GuardInputError)) throw err;
  console.error(`${err.name}: ${err.message}`);
  process.exitCode = EXIT_MALFORMED_INPUT;
}
