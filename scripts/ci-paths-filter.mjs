#!/usr/bin/env node
/**
 * Classifies changed repository paths into CI execution scope, job flags, and impacted test shards.
 *
 *   git diff --name-only <base> HEAD | node scripts/ci-paths-filter.mjs [--full] [--json]
 *
 * Output (default key=value lines for GITHUB_OUTPUT):
 *   code=true|false
 *   test_scope=none|scoped|full
 *   test_shards=[1,2,...]
 *   conformance_run=true|false
 *   integration_run=true|false
 *   coverage_run=true|false
 *   domains=<comma list>
 *   test_count=<integer>
 *   reason=<short summary>
 *
 * Runs with zero external dependencies directly after checkout. Fails open to `full` whenever
 * no comparable base exists, any changed path is unclassified, or impacted test load nears full CI.
 */
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FILE_OVERHEAD_SECONDS, listShardedTests, loadDurations, MAX_SHARDS } from './ci-test-shards.mjs';
import { FILTERED_REDIS_TEST_SUITES, REDIS_TEST_SUITES } from './run-redis-tests.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const PATHS_FILTER_CONFIG_FILE = path.join(ROOT, '.github', 'ci', 'paths-filter.json');
export const FULL_TEST_SHARDS = 8;

const SCHEMA_VERSION = 1;
export const MAX_CONFIG_BYTES = 1024 * 1024;
export const MAX_CHANGED_PATHS = 100_000;
export const MAX_PATH_LENGTH = 1024;
export const MAX_DOMAINS = 64;
export const MAX_PATTERNS = 512;
export const MAX_PATTERN_LENGTH = 2000;
export const MAX_GRAPH_FILES = 20_000;
export const MAX_FILE_BYTES = 2 * 1024 * 1024;

const CODE_FILE_EXT = /\.(?:ts|tsx|mjs|js|cjs)$/;
const GRAPH_ROOT_DIRS = ['src', 'tests', 'scripts', 'bench'];
const SKIP_DIR_NAMES = new Set(['node_modules', '.next', 'dist', 'fixtures']);
const IMPORT_SPEC_RE = /(?:from\s+|import\s*\(\s*|require\s*\(\s*|vi\.(?:mock|doMock|importActual|importMock)\s*\(\s*|import\s+)["']([^"']+)["']/g;
const NON_TS_LITERAL_DIRS = new Set(['.github', 'deploy', 'docs', 'docs-site', 'messages', 'public', 'sdk', 'bench', 'scripts']);
const FALLBACK_DURATION_SECONDS = 1;

const REDIS_SUITE_SET = new Set([
  ...REDIS_TEST_SUITES,
  ...FILTERED_REDIS_TEST_SUITES.map((entry) => entry.file),
]);

export class PathsFilterError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PathsFilterError';
  }
}

function compileRegex(pattern, label) {
  if (typeof pattern !== 'string' || pattern === '' || pattern.length > MAX_PATTERN_LENGTH) {
    throw new PathsFilterError(`${label} must be a non-empty string of at most ${MAX_PATTERN_LENGTH} chars`);
  }
  try {
    return new RegExp(pattern);
  } catch (error) {
    throw new PathsFilterError(`${label} is invalid: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function compilePatternList(list, label, allowEmpty = false) {
  if (!Array.isArray(list) || (!allowEmpty && list.length === 0) || list.length > MAX_PATTERNS) {
    throw new PathsFilterError(`${label} must be an array of ${allowEmpty ? 0 : 1}..${MAX_PATTERNS} patterns`);
  }
  return list.map((pattern, index) => compileRegex(pattern, `${label}[${index}]`));
}

function validateDocsOnly(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PathsFilterError('docsOnly must be an object');
  }
  return {
    directories: compilePatternList(raw.directories, 'docsOnly.directories'),
    markdownPattern: compileRegex(raw.markdownPattern, 'docsOnly.markdownPattern'),
    markdownInputDirectories: compilePatternList(raw.markdownInputDirectories, 'docsOnly.markdownInputDirectories'),
    generatedCodeDocs: compilePatternList(raw.generatedCodeDocs, 'docsOnly.generatedCodeDocs'),
  };
}

function validateDomains(rawDomains) {
  if (!Array.isArray(rawDomains) || rawDomains.length === 0 || rawDomains.length > MAX_DOMAINS) {
    throw new PathsFilterError(`domains must be an array of 1..${MAX_DOMAINS} entries`);
  }
  const seen = new Set();
  return rawDomains.map((entry, index) => {
    const where = `domains[${index}]`;
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new PathsFilterError(`${where} must be an object`);
    }
    if (typeof entry.name !== 'string' || !/^[a-z][a-z0-9-]*$/.test(entry.name) || seen.has(entry.name)) {
      throw new PathsFilterError(`${where}.name must be a unique lowercase kebab identifier`);
    }
    seen.add(entry.name);
    if (typeof entry.runConformance !== 'boolean' || typeof entry.runIntegration !== 'boolean') {
      throw new PathsFilterError(`${where} requires boolean runConformance and runIntegration`);
    }
    return {
      name: entry.name,
      match: compileRegex(entry.match, `${where}.match`),
      testPatterns: compilePatternList(entry.testPatterns, `${where}.testPatterns`, true),
      runConformance: entry.runConformance,
      runIntegration: entry.runIntegration,
    };
  });
}

/** Validates and compiles a parsed paths-filter configuration. */
export function validatePathsFilterConfig(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PathsFilterError('paths-filter config must be an object');
  }
  if (raw.schemaVersion !== SCHEMA_VERSION) {
    throw new PathsFilterError(`schemaVersion must be ${SCHEMA_VERSION}`);
  }
  const fullTestShards = raw.fullTestShards;
  if (!Number.isInteger(fullTestShards) || fullTestShards < 1 || fullTestShards > MAX_SHARDS) {
    throw new PathsFilterError(`fullTestShards must be an integer from 1 to ${MAX_SHARDS}`);
  }
  const fullPromoteShardThreshold = raw.fullPromoteShardThreshold;
  if (!Number.isInteger(fullPromoteShardThreshold) || fullPromoteShardThreshold < 1 || fullPromoteShardThreshold > fullTestShards) {
    throw new PathsFilterError(`fullPromoteShardThreshold must be an integer from 1 to ${fullTestShards}`);
  }
  if (!Array.isArray(raw.barrierHubs) || raw.barrierHubs.some((hub) => typeof hub !== 'string' || hub === '')) {
    throw new PathsFilterError('barrierHubs must be an array of non-empty paths');
  }
  return {
    fullTestShards,
    fullPromoteShardThreshold,
    docsOnly: validateDocsOnly(raw.docsOnly),
    fullScopePatterns: compilePatternList(raw.fullScopePatterns, 'fullScopePatterns'),
    barrierHubs: new Set(raw.barrierHubs),
    domains: validateDomains(raw.domains),
  };
}

export function loadPathsFilterConfig(file = PATHS_FILTER_CONFIG_FILE) {
  const stat = lstatSync(file);
  if (stat.size > MAX_CONFIG_BYTES) {
    throw new PathsFilterError(`${file} exceeds ${MAX_CONFIG_BYTES} bytes`);
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new PathsFilterError(`${file} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  return validatePathsFilterConfig(parsed);
}

/** Returns true when `file` is documentation-only and carries no code/image/drift impact. */
export function isDocsOnlyPath(file, docsOnly) {
  if (docsOnly.generatedCodeDocs.some((pattern) => pattern.test(file))) return false;
  if (docsOnly.directories.some((pattern) => pattern.test(file))) return true;
  if (docsOnly.markdownPattern.test(file) && !docsOnly.markdownInputDirectories.some((pattern) => pattern.test(file))) {
    return true;
  }
  return false;
}

function walkCodeFiles(root) {
  const found = [];
  const walk = (relDir) => {
    const absDir = path.join(root, relDir);
    if (!existsSync(absDir)) return;
    for (const entry of readdirSync(absDir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const relPath = `${relDir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!SKIP_DIR_NAMES.has(entry.name)) walk(relPath);
      } else if (entry.isFile() && CODE_FILE_EXT.test(entry.name)) {
        if (found.length >= MAX_GRAPH_FILES) {
          throw new PathsFilterError(`graph file count exceeds ${MAX_GRAPH_FILES}`);
        }
        found.push(relPath);
      }
    }
  };
  for (const dir of GRAPH_ROOT_DIRS) walk(dir);
  return found.sort();
}

function loadPackageImports(root) {
  const pkgPath = path.join(root, 'package.json');
  if (!existsSync(pkgPath)) return {};
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    return pkg && typeof pkg.imports === 'object' && pkg.imports !== null ? pkg.imports : {};
  } catch {
    return {};
  }
}

function resolveCandidatePath(base, fileSet) {
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.mjs`,
    `${base}.js`,
    base.replace(/\.js$/, '.ts'),
    base.replace(/\.js$/, '.tsx'),
    `${base}/index.ts`,
    `${base}/index.tsx`,
    `${base}/index.mjs`,
    `${base}/index.js`,
  ];
  return candidates.find((candidate) => fileSet.has(candidate)) ?? null;
}

function collectMappingStrings(value, out) {
  if (typeof value === 'string') {
    out.push(value);
  } else if (value !== null && typeof value === 'object') {
    for (const nested of Object.values(value)) {
      collectMappingStrings(nested, out);
    }
  }
}

function resolveImportTargets(fromFile, spec, fileSet, pkgImports) {
  const bases = [];
  if (spec.startsWith('@/')) {
    bases.push(`src/${spec.slice(2)}`);
  } else if (spec.startsWith('#')) {
    const mapped = pkgImports[spec];
    if (!mapped) return [];
    const rawTargets = [];
    collectMappingStrings(mapped, rawTargets);
    for (const target of rawTargets) {
      bases.push(target.replace(/^\.\//, ''));
    }
  } else if (spec.startsWith('.')) {
    bases.push(path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), spec)));
  } else {
    return [];
  }
  const resolved = [];
  for (const base of bases) {
    const match = resolveCandidatePath(base, fileSet);
    if (match && !resolved.includes(match)) resolved.push(match);
  }
  return resolved;
}

/**
 * Builds the static reverse-import graph and caches raw test source contents for literal asset reference checks.
 */
export function buildImportGraph(root = ROOT) {
  const files = walkCodeFiles(root);
  const fileSet = new Set(files);
  const pkgImports = loadPackageImports(root);
  const reverseImports = new Map();
  const testSources = new Map();

  for (const file of files) {
    const absPath = path.join(root, file);
    const stat = lstatSync(absPath);
    if (stat.size > MAX_FILE_BYTES) continue;
    const text = readFileSync(absPath, 'utf8');
    if (file.startsWith('tests/') && file.endsWith('.test.ts') && !file.endsWith('.perf.test.ts')) {
      testSources.set(file, text);
    }
    IMPORT_SPEC_RE.lastIndex = 0;
    let match;
    while ((match = IMPORT_SPEC_RE.exec(text)) !== null) {
      const targets = resolveImportTargets(file, match[1], fileSet, pkgImports);
      for (const target of targets) {
        let importers = reverseImports.get(target);
        if (!importers) {
          importers = new Set();
          reverseImports.set(target, importers);
        }
        importers.add(file);
      }
    }
  }
  return { reverseImports, testSources };
}

function collectReverseImportedTests(changedPaths, reverseImports, barrierHubs, shardedSet) {
  const visited = new Set(changedPaths);
  const queue = [...changedPaths];
  const matched = new Set();

  let head = 0;
  while (head < queue.length) {
    const current = queue[head++];
    if (shardedSet.has(current)) matched.add(current);
    const dependents = reverseImports.get(current);
    if (!dependents) continue;
    for (const dep of dependents) {
      if (barrierHubs.has(dep) || visited.has(dep)) continue;
      visited.add(dep);
      queue.push(dep);
    }
  }
  return matched;
}

function collectLiteralReferencedTests(changedPaths, testSources, shardedSet) {
  const tokens = new Set();
  for (const file of changedPaths) {
    const topDir = file.split('/')[0];
    if (file.includes('/') && !NON_TS_LITERAL_DIRS.has(topDir)) continue;
    tokens.add(file);
    const base = path.posix.basename(file);
    if (base.length >= 6 && base !== 'index.ts' && base !== 'README.md') {
      tokens.add(base);
    }
  }
  if (tokens.size === 0) return new Set();

  const tokenList = [...tokens];
  const matched = new Set();
  for (const [testFile, content] of testSources.entries()) {
    if (!shardedSet.has(testFile)) continue;
    if (tokenList.some((token) => content.includes(token))) {
      matched.add(testFile);
    }
  }
  return matched;
}

function computeMedianDuration(files, durations) {
  const known = files.filter((file) => Object.hasOwn(durations, file)).map((file) => durations[file]);
  if (known.length === 0) return FALLBACK_DURATION_SECONDS;
  known.sort((a, b) => a - b);
  const mid = Math.floor(known.length / 2);
  return known.length % 2 === 1 ? known[mid] : (known[mid - 1] + known[mid]) / 2;
}

function computePlannedSeconds(files, durations, fallback) {
  let total = 0;
  for (const file of files) {
    const seconds = Object.hasOwn(durations, file) ? durations[file] : fallback;
    total += seconds + FILE_OVERHEAD_SECONDS;
  }
  return total;
}

function makeShardRange(count) {
  return Array.from({ length: count }, (_, index) => index + 1);
}

function buildFullResult(shardedTests, fullTestShards, reason, domains = [], unclassified = []) {
  return {
    code: true,
    scope: 'full',
    reason,
    domains,
    testFiles: [...shardedTests],
    shardCount: fullTestShards,
    testShards: makeShardRange(fullTestShards),
    conformanceRun: true,
    integrationRun: true,
    coverageRun: true,
    unclassified,
  };
}

function buildDocsOnlyResult() {
  return {
    code: false,
    scope: 'none',
    reason: 'docs-only',
    domains: [],
    testFiles: [],
    shardCount: 0,
    testShards: [1],
    conformanceRun: false,
    integrationRun: false,
    coverageRun: false,
    unclassified: [],
  };
}

function normalizeChangedPaths(rawPaths) {
  if (rawPaths.length > MAX_CHANGED_PATHS) {
    throw new PathsFilterError(`more than ${MAX_CHANGED_PATHS} changed paths`);
  }
  const normalized = [];
  for (const raw of rawPaths) {
    const trimmed = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (trimmed === '') continue;
    if (trimmed.length > MAX_PATH_LENGTH) {
      throw new PathsFilterError(`changed path exceeds ${MAX_PATH_LENGTH} chars`);
    }
    normalized.push(trimmed);
  }
  return [...new Set(normalized)].sort();
}

function classifyChangedFiles(codePaths, config) {
  const fullTriggers = [];
  const matchedDomains = new Set();
  const domainObjects = [];
  const unclassified = [];
  let conformanceRun = false;
  let integrationRun = false;

  for (const file of codePaths) {
    if (config.fullScopePatterns.some((pattern) => pattern.test(file))) {
      fullTriggers.push(file);
      continue;
    }
    if (REDIS_SUITE_SET.has(file)) integrationRun = true;
    const domain = config.domains.find((candidate) => candidate.match.test(file));
    if (!domain) {
      unclassified.push(file);
      continue;
    }
    if (!matchedDomains.has(domain.name)) {
      matchedDomains.add(domain.name);
      domainObjects.push(domain);
    }
    if (domain.runConformance) conformanceRun = true;
    if (domain.runIntegration) integrationRun = true;
  }

  return {
    fullTriggers,
    matchedDomains: [...matchedDomains].sort(),
    domainObjects,
    unclassified,
    conformanceRun,
    integrationRun,
  };
}

/**
 * Computes CI execution scope, job flags, and impacted test files for a list of changed paths.
 */
export function selectImpactedTests(rawChangedPaths, config = loadPathsFilterConfig(), options = {}) {
  const root = options.root ?? ROOT;
  const shardedTests = options.shardedTests ?? listShardedTests(root);
  const durations = options.durations ?? loadDurations();

  if (options.forceFull) {
    return buildFullResult(shardedTests, config.fullTestShards, options.forceFullReason ?? 'forced-full');
  }

  const changedPaths = normalizeChangedPaths(rawChangedPaths);
  if (changedPaths.length === 0) {
    return buildFullResult(shardedTests, config.fullTestShards, 'empty-diff-fail-open');
  }

  const codePaths = changedPaths.filter((file) => !isDocsOnlyPath(file, config.docsOnly));
  if (codePaths.length === 0) {
    return buildDocsOnlyResult();
  }

  const classified = classifyChangedFiles(codePaths, config);
  if (classified.fullTriggers.length > 0) {
    return buildFullResult(
      shardedTests,
      config.fullTestShards,
      `full-scope-path:${classified.fullTriggers[0]}`,
      classified.matchedDomains
    );
  }
  if (classified.unclassified.length > 0) {
    return buildFullResult(
      shardedTests,
      config.fullTestShards,
      `unclassified-fail-open:${classified.unclassified[0]}`,
      classified.matchedDomains,
      classified.unclassified
    );
  }

  const shardedSet = new Set(shardedTests);
  const graph = options.graph ?? buildImportGraph(root);
  const selected = collectReverseImportedTests(codePaths, graph.reverseImports, config.barrierHubs, shardedSet);

  for (const file of collectLiteralReferencedTests(codePaths, graph.testSources, shardedSet)) {
    selected.add(file);
  }
  for (const domain of classified.domainObjects) {
    for (const pattern of domain.testPatterns) {
      for (const testFile of shardedTests) {
        if (pattern.test(testFile)) selected.add(testFile);
      }
    }
  }

  const testFiles = [...selected].sort();
  if (testFiles.length === 0) {
    return buildFullResult(shardedTests, config.fullTestShards, 'no-impacted-tests-fail-open', classified.matchedDomains);
  }

  const fallback = computeMedianDuration(shardedTests, durations);
  const fullLoad = computePlannedSeconds(shardedTests, durations, fallback);
  const targetShardLoad = Math.max(1, fullLoad / config.fullTestShards);
  const selectedLoad = computePlannedSeconds(testFiles, durations, fallback);
  const shardCount = Math.max(
    1,
    Math.min(config.fullTestShards, testFiles.length, Math.ceil(selectedLoad / targetShardLoad))
  );

  if (shardCount >= config.fullPromoteShardThreshold) {
    return buildFullResult(
      shardedTests,
      config.fullTestShards,
      `promoted-to-full:${testFiles.length}-tests`,
      classified.matchedDomains
    );
  }

  return {
    code: true,
    scope: 'scoped',
    reason: `scoped:${classified.matchedDomains.join('+')}`,
    domains: classified.matchedDomains,
    testFiles,
    shardCount,
    testShards: makeShardRange(shardCount),
    conformanceRun: classified.conformanceRun,
    integrationRun: classified.integrationRun,
    coverageRun: false,
    unclassified: [],
  };
}

function main(argv) {
  const forceFull = argv.includes('--full');
  const asJson = argv.includes('--json');
  const reasonIdx = argv.indexOf('--reason');
  const forceFullReason = reasonIdx !== -1 && argv[reasonIdx + 1] ? argv[reasonIdx + 1] : 'forced-full';
  const stdinText = forceFull ? '' : readFileSync(0, 'utf8');
  const changedPaths = stdinText.split('\n');
  const result = selectImpactedTests(changedPaths, loadPathsFilterConfig(), {
    forceFull,
    forceFullReason,
  });

  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  const lines = [
    `code=${result.code}`,
    `test_scope=${result.scope}`,
    `test_shards=${JSON.stringify(result.testShards)}`,
    `conformance_run=${result.conformanceRun}`,
    `integration_run=${result.integrationRun}`,
    `coverage_run=${result.coverageRun}`,
    `domains=${result.domains.join(',')}`,
    `test_count=${result.testFiles.length}`,
    `reason=${result.reason}`,
  ];
  console.log(lines.join('\n'));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
