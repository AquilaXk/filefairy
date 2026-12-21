import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { builtinModules } from 'node:module';
import ts from 'typescript';

/**
 * Automated Anti-Cheating & Integrity Guard
 *
 * Deterministically scans the codebase using whole-file regex and TypeScript AST analysis:
 * 1. Circular Mocking (G1, G1b): Independent test oracles importing production modules or self-validating inverse pairs.
 * 2. Silent Passes & Positive Guards (G2, G2b, G2c): Bypasses on missing CLI tools, positive guards skipping verifications,
 *    and skips that stay silent under ORACLE_STRICT_MODE=1.
 * 3. Production Hardcoded Cheats (G3, G3b, G3c): Dummy string placeholders, fixed truncations, and unreferenced inputs.
 * 4. Hollow & Weak Assertions (G4, G4b, G4c): Tautologies, tests composed exclusively of weak assertions, and
 *    `toBeDefined()` on lookups that return `null` (not `undefined`) when the entry is missing.
 * 5. Governance (G5, G6): Automation reaching external hosts and built-in imports without the node: prefix.
 * 7. Absolute time bounds (G7, G7b): a measured time compared with a fixed bound in a file the pull request gate runs, and a
 *    hang-guard constant under the floor that makes it a hang guard.
 * 8. Secret-like literals (G8): hardcoded tokens matching external secret scanners (webhook signing secrets, provider API keys,
 *    non-example AWS access key IDs, PEM private key blocks) that belong behind dynamic generation or obvious test placeholders.
 * 6. Ratchet Baseline: Baseline violation tracking with strict ratcheting down.
 */

export interface Violation {
  file: string;
  line: number;
  rule: string;
  snippet: string;
  message: string;
  symbol?: string;
  severity?: 'error' | 'warning';
}

export interface BaselineEntry {
  rule: string;
  file: string;
  symbol?: string;
  reason: string;
  owningWP: string;
}

const ROOT_DIR = process.env.GUARD_ROOT ? path.resolve(process.env.GUARD_ROOT) : path.resolve(__dirname, '..');
const SRC_DIR = path.join(ROOT_DIR, 'src');
const TESTS_DIR = path.join(ROOT_DIR, 'tests');

const EXCLUDED_DIRS = new Set([
  'node_modules',
  '.next',
  '.git',
  '.turbo',
  'dist',
  'build',
  'out',
  'coverage',
  '.cache',
  '.worktrees',
  '.venv',
  '__pycache__',
]);

const SUPPORTED_EXTENSIONS = /\.(ts|tsx|js|jsx|mjs|cjs)$/;
const SECRET_SCAN_EXTENSIONS = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|java|cs|php|rb|sh|md|mdx|json|yml|yaml)$/;

type AntiCheatGateKey = 'g1' | 'g1b' | 'g2' | 'g2c' | 'g3' | 'g4' | 'g56' | 'g7' | 'g8';

interface FileGateCacheEntry {
  hash: string;
  gates: Partial<Record<AntiCheatGateKey, Violation[]>>;
  g2cDeps?: Array<[string, string | null]>;
}

interface DiskScanCachePayload {
  version: number;
  configHash: string;
  entries: Record<string, FileGateCacheEntry>;
}

interface ExcludedCacheMatcher {
  basename: string;
  paths: string[];
}

interface GuardScanCache {
  dirs: Map<string, string[]>;
  files: Map<string, string>;
  hashes: Map<string, string | null>;
  sourceFiles: Map<string, ts.SourceFile>;
  skipSources: Map<string, ts.SourceFile | null>;
  diskCacheEnabled: boolean;
  diskCachePath?: string;
  excludedCache: ExcludedCacheMatcher | null;
  diskConfigHash: string;
  diskEntries: Map<string, FileGateCacheEntry>;
  nextDiskEntries: Map<string, FileGateCacheEntry>;
  diskCacheDirty: boolean;
  g2cActiveDeps: Set<string> | null;
}

const ANTI_CHEAT_CACHE_VERSION = 1;
let activeScanCache: GuardScanCache | null = null;

function sha256Text(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function computeGuardConfigHash(): string {
  const hash = crypto.createHash('sha256');
  hash.update(String(ANTI_CHEAT_CACHE_VERSION));
  hash.update('\0');
  hash.update(ts.version);
  hash.update('\0');
  try {
    hash.update(fs.readFileSync(__filename, 'utf-8'));
  } catch {
    hash.update(__filename);
  }
  hash.update('\0');
  try {
    hash.update(fs.readFileSync(STRICT_SKIP_HELPERS_PATH, 'utf-8'));
  } catch {
    hash.update('missing-strict-skip');
  }
  return hash.digest('hex').slice(0, 16);
}

function resolveDiskCachePath(options: { targetDir?: string; cachePath?: string; useCache?: boolean }): string | undefined {
  if (options.useCache === false) return undefined;
  if (options.cachePath) return options.cachePath;
  if (options.targetDir) return undefined;
  if (process.env.GUARD_ANTI_CHEAT_NO_CACHE === '1' || process.env.CI === 'true') return undefined;
  const nmDir = path.join(ROOT_DIR, 'node_modules');
  if (!fs.existsSync(nmDir)) return undefined;
  const resolvedRoot = fs.realpathSync(ROOT_DIR);
  const rootHash = sha256Text(resolvedRoot).slice(0, 8);
  const configHash = computeGuardConfigHash();
  return path.join(nmDir, '.cache', 'guard-anti-cheat', `cache-${rootHash}-${configHash}.json`);
}

function loadDiskCacheEntries(cachePath: string | undefined, configHash: string): Map<string, FileGateCacheEntry> {
  const entries = new Map<string, FileGateCacheEntry>();
  if (!cachePath || !fs.existsSync(cachePath)) return entries;
  try {
    const raw = JSON.parse(fs.readFileSync(cachePath, 'utf-8')) as Partial<DiskScanCachePayload>;
    if (raw.version !== ANTI_CHEAT_CACHE_VERSION || raw.configHash !== configHash || !raw.entries || typeof raw.entries !== 'object') {
      return entries;
    }
    for (const [key, entry] of Object.entries(raw.entries)) {
      if (entry && typeof entry.hash === 'string' && entry.gates && typeof entry.gates === 'object') {
        entries.set(key, entry);
      }
    }
  } catch {
    // Corrupted or partial cache file: ignore and rebuild cleanly.
  }
  return entries;
}

function saveDiskCache(cache: GuardScanCache): void {
  if (!cache.diskCacheEnabled || !cache.diskCachePath) return;
  if (!cache.diskCacheDirty && cache.nextDiskEntries.size === cache.diskEntries.size) return;
  try {
    fs.mkdirSync(path.dirname(cache.diskCachePath), { recursive: true });
    const entries: Record<string, FileGateCacheEntry> = {};
    for (const [key, entry] of cache.nextDiskEntries.entries()) {
      entries[key] = entry;
    }
    const payload: DiskScanCachePayload = {
      version: ANTI_CHEAT_CACHE_VERSION,
      configHash: cache.diskConfigHash,
      entries,
    };
    const tmpPath = `${cache.diskCachePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload), 'utf-8');
    fs.renameSync(tmpPath, cache.diskCachePath);
  } catch {
    // Non-fatal in read-only environments.
  }
}

function canonicalizePath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const tail: string[] = [];
  let cursor = resolved;
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) return resolved;
    tail.unshift(path.basename(cursor));
    cursor = parent;
  }
  try {
    return path.join(fs.realpathSync(cursor), ...tail);
  } catch {
    return resolved;
  }
}

function resolveExcludedCacheMatcher(diskCachePath: string | undefined): ExcludedCacheMatcher | null {
  if (!diskCachePath) return null;
  const resolved = path.resolve(diskCachePath);
  const canonical = canonicalizePath(resolved);
  return {
    basename: path.basename(resolved),
    paths: canonical === resolved ? [resolved] : [resolved, canonical],
  };
}

function isExcludedCacheFile(filePath: string, matcher: ExcludedCacheMatcher | null): boolean {
  if (!matcher) return false;
  const base = path.basename(filePath);
  if (base !== matcher.basename && !base.startsWith(`${matcher.basename}.tmp.`)) {
    return false;
  }
  const resolved = path.resolve(filePath);
  const canonical = canonicalizePath(resolved);
  for (const cachePath of matcher.paths) {
    if (
      resolved === cachePath ||
      canonical === cachePath ||
      resolved.startsWith(`${cachePath}.tmp.`) ||
      canonical.startsWith(`${cachePath}.tmp.`)
    ) {
      return true;
    }
  }
  return false;
}

function createScanCache(options: { targetDir?: string; cachePath?: string; useCache?: boolean } = {}): GuardScanCache {
  const diskConfigHash = computeGuardConfigHash();
  const diskCachePath = resolveDiskCachePath(options);
  const diskCacheEnabled = Boolean(diskCachePath);
  const diskEntries = loadDiskCacheEntries(diskCachePath, diskConfigHash);
  return {
    dirs: new Map(),
    files: new Map(),
    hashes: new Map(),
    sourceFiles: new Map(),
    skipSources: new Map(),
    diskCacheEnabled,
    diskCachePath,
    excludedCache: resolveExcludedCacheMatcher(diskCachePath),
    diskConfigHash,
    diskEntries,
    nextDiskEntries: new Map(),
    diskCacheDirty: false,
    g2cActiveDeps: null,
  };
}

function fileContentHash(filePath: string): string | null {
  const cache = activeScanCache;
  if (cache) {
    const hit = cache.hashes.get(filePath);
    if (hit !== undefined) return hit;
  }
  if (!fs.existsSync(filePath)) {
    cache?.hashes.set(filePath, null);
    return null;
  }
  const content = readCachedFile(filePath);
  const digest = sha256Text(content);
  cache?.hashes.set(filePath, digest);
  return digest;
}

function getCachedGateViolations(filePath: string, gate: AntiCheatGateKey): Violation[] | undefined {
  const cache = activeScanCache;
  if (!cache?.diskCacheEnabled) return undefined;
  const relKey = path.relative(ROOT_DIR, filePath);
  const entry = cache.diskEntries.get(relKey);
  if (!entry) return undefined;
  const cachedViolations = entry.gates[gate];
  if (cachedViolations === undefined) return undefined;
  const currentHash = fileContentHash(filePath);
  if (currentHash === null || entry.hash !== currentHash) return undefined;
  if (gate === 'g2c' && entry.g2cDeps) {
    for (const [depRel, depHash] of entry.g2cDeps) {
      if (fileContentHash(path.resolve(ROOT_DIR, depRel)) !== depHash) {
        return undefined;
      }
    }
  }
  const next = cache.nextDiskEntries.get(relKey) ?? { hash: currentHash, gates: {} };
  next.gates[gate] = cachedViolations;
  if (gate === 'g2c' && entry.g2cDeps) {
    next.g2cDeps = entry.g2cDeps;
  }
  cache.nextDiskEntries.set(relKey, next);
  return cachedViolations;
}

function setCachedGateViolations(
  filePath: string,
  gate: AntiCheatGateKey,
  violations: Violation[],
  g2cDeps?: Array<[string, string | null]>
): void {
  const cache = activeScanCache;
  if (!cache?.diskCacheEnabled) return;
  const currentHash = fileContentHash(filePath);
  if (currentHash === null) return;
  const relKey = path.relative(ROOT_DIR, filePath);
  const next = cache.nextDiskEntries.get(relKey) ?? { hash: currentHash, gates: {} };
  next.hash = currentHash;
  next.gates[gate] = violations;
  if (g2cDeps !== undefined) {
    next.g2cDeps = g2cDeps;
  }
  cache.nextDiskEntries.set(relKey, next);
  cache.diskCacheDirty = true;
}

function readCachedFile(filePath: string): string {
  const cache = activeScanCache;
  if (cache) {
    const hit = cache.files.get(filePath);
    if (hit !== undefined) return hit;
  }
  const content = fs.readFileSync(filePath, 'utf-8');
  cache?.files.set(filePath, content);
  return content;
}

function parseCachedSourceFile(filePath: string, content?: string): ts.SourceFile {
  const cache = activeScanCache;
  if (cache) {
    const hit = cache.sourceFiles.get(filePath);
    if (hit !== undefined) return hit;
  }
  const text = content ?? readCachedFile(filePath);
  const sf = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true);
  cache?.sourceFiles.set(filePath, sf);
  return sf;
}

function walkDirectory(dir: string, extension: RegExp, fileList: string[]): void {
  if (!fs.existsSync(dir)) return;
  const excludedCache = activeScanCache?.excludedCache ?? null;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!EXCLUDED_DIRS.has(entry.name)) {
        walkDirectory(fullPath, extension, fileList);
      }
    } else if (entry.isFile() && extension.test(entry.name)) {
      if (isExcludedCacheFile(fullPath, excludedCache)) {
        continue;
      }
      fileList.push(fullPath);
    }
  }
}

function scanDirectory(dir: string, extension: RegExp = SUPPORTED_EXTENSIONS): string[] {
  const cache = activeScanCache;
  const key = `${dir}\0${extension.source}`;
  if (cache) {
    const hit = cache.dirs.get(key);
    if (hit !== undefined) return hit;
  }
  const fileList: string[] = [];
  walkDirectory(dir, extension, fileList);
  cache?.dirs.set(key, fileList);
  return fileList;
}

function getLineAndSnippet(
  content: string,
  index: number,
  matchLength: number = 0
): { line: number; snippet: string } {
  const upToMatch = content.slice(0, index);
  const line = upToMatch.split('\n').length;
  const lineStart = content.lastIndexOf('\n', index) + 1;
  let lineEnd = content.indexOf('\n', index + Math.max(matchLength, 1));
  if (lineEnd === -1) lineEnd = content.length;
  const snippet = content.slice(lineStart, lineEnd).replace(/\s+/g, ' ').trim();
  return {
    line,
    snippet: snippet.length > 120 ? snippet.slice(0, 117) + '...' : snippet,
  };
}

function getNodeSnippet(sourceFile: ts.SourceFile, node: ts.Node): { line: number; snippet: string } {
  const start = node.getStart(sourceFile);
  const { line } = sourceFile.getLineAndCharacterOfPosition(start);
  const text = node.getText(sourceFile).replace(/\s+/g, ' ').trim();
  return {
    line: line + 1,
    snippet: text.length > 120 ? text.slice(0, 117) + '...' : text,
  };
}

// ============================================================================
// Gate 1b helpers: reciprocal calls inside one test
// ============================================================================
const TEST_FUNCTION_NAMES: ReadonlySet<string> = new Set(['it', 'test', 'oracleTest']);
const TEST_FUNCTION_MODIFIERS: ReadonlySet<string> = new Set(['only', 'concurrent']);

/** A function a test calls: its name (the property name for a member call) and the text of the object it is called on, if any. */
interface CalledFunction {
  name: string;
  receiver: string;
}

function calledFunction(callee: ts.Expression, sf: ts.SourceFile): CalledFunction | null {
  if (ts.isIdentifier(callee)) return { name: callee.text, receiver: '' };
  if (ts.isPropertyAccessExpression(callee)) return { name: callee.name.text, receiver: callee.expression.getText(sf) };
  return null;
}

/** `it(...)`, `test.only(...)`, `oracleTest(...)`, and the table forms `it.each(cases)(...)` and ``it.each`table`(...)``. */
function isTestCall(call: ts.CallExpression): boolean {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return TEST_FUNCTION_NAMES.has(callee.text);
  if (ts.isPropertyAccessExpression(callee)) {
    return ts.isIdentifier(callee.expression) && TEST_FUNCTION_NAMES.has(callee.expression.text) && TEST_FUNCTION_MODIFIERS.has(callee.name.text);
  }
  let table: ts.Expression | null = null;
  if (ts.isCallExpression(callee)) table = callee.expression;
  if (ts.isTaggedTemplateExpression(callee)) table = callee.tag;
  return table !== null && ts.isPropertyAccessExpression(table) && table.name.text === 'each' && ts.isIdentifier(table.expression) && TEST_FUNCTION_NAMES.has(table.expression.text);
}

/** The inverse of each verb: a function named after the first is paired with one of the second that has the same suffix. */
const RECIPROCAL_VERBS: ReadonlyArray<{ forward: RegExp; backward: RegExp }> = [
  { forward: /^(?:encode|serialize|create)(?=$|[A-Z0-9])/, backward: /^(?:parse|decode|deserialize|extract)(?=$|[A-Z0-9])/ },
  { forward: /^compress(?=$|[A-Z0-9])/, backward: /^decompress(?=$|[A-Z0-9])/ },
];

function verbSuffix(name: string, verb: RegExp): string | null {
  const match = verb.exec(name);
  return match === null ? null : name.slice(match[0].length);
}

/**
 * Whether the calls hold a function and its inverse: `decodeFrame` with `encodeFrame`, `deserialize` with `serialize`,
 * `codec.decode` with `codec.encode`. The suffixes must be equal, so `createTempDir` and `extractText` are not a pair. A bare
 * verb (empty suffix) pairs only on the same object, which keeps `JSON.parse` and `Object.create` apart.
 */
function callsReciprocalFunctions(calls: readonly CalledFunction[]): boolean {
  return RECIPROCAL_VERBS.some(({ forward, backward }) =>
    calls.some((encoder) => {
      const suffix = verbSuffix(encoder.name, forward);
      if (suffix === null) return false;
      return calls.some((decoder) => verbSuffix(decoder.name, backward) === suffix && (suffix !== '' || decoder.receiver === encoder.receiver));
    })
  );
}

// ============================================================================
// Gate 1: Circular Mocking (Regex G1 + AST G1b)
// ============================================================================
function checkCircularMocking(targetDir?: string): Violation[] {
  const violations: Violation[] = [];
  const scanDirs = targetDir
    ? [targetDir]
    : [path.join(TESTS_DIR, 'helpers'), path.join(ROOT_DIR, 'scripts')];
  const oracleFiles = scanDirs
    .flatMap((dir) => scanDirectory(dir, SUPPORTED_EXTENSIONS))
    .filter((f) => !f.endsWith('guard-anti-cheat.ts') && !f.endsWith('guard-anti-cheat-rules.test.ts'));

  const circularPatterns = [
    {
      regex: /(?:import\s+[\s\S]*?\s+from|require\s*\(|import\s*\()\s*['"](@\/lib\/conversions|@\/worker\/engines|\.\.?\/[^'"]*(?:\/conversions|\/engines))(?:\/[^'"]*)?['"]/gs,
      desc: 'Oracle, test helper, or corpus script directly imports production conversion/engine modules. Oracles and corpus generation must be independent.',
    },
  ];

  for (const file of oracleFiles) {
    const cached = getCachedGateViolations(file, 'g1');
    if (cached !== undefined) {
      violations.push(...cached);
      continue;
    }
    const fileViolations: Violation[] = [];
    const content = readCachedFile(file);
    for (const pattern of circularPatterns) {
      pattern.regex.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = pattern.regex.exec(content)) !== null) {
        const { line, snippet } = getLineAndSnippet(content, match.index, match[0].length);
        fileViolations.push({
          file: path.relative(ROOT_DIR, file),
          line,
          rule: 'ANTI-CIRCULAR-MOCKING',
          snippet,
          message: pattern.desc,
        });
      }
    }
    setCachedGateViolations(file, 'g1', fileViolations);
    violations.push(...fileViolations);
  }

  // G1b AST: Circular mocking warning in tests (inverse pairs feeding into each other)
  const testFiles = scanDirectory(targetDir || TESTS_DIR, SUPPORTED_EXTENSIONS)
    .filter((f) => !f.endsWith('guard-anti-cheat-rules.test.ts'));

  for (const file of testFiles) {
    const cached = getCachedGateViolations(file, 'g1b');
    if (cached !== undefined) {
      violations.push(...cached);
      continue;
    }
    const fileViolations: Violation[] = [];
    const sf = parseCachedSourceFile(file);

    function checkG1b(node: ts.Node) {
      if (ts.isCallExpression(node) && isTestCall(node)) {
        let testTitle = 'unknown';
        if (node.arguments.length > 0 && (ts.isStringLiteral(node.arguments[0]) || ts.isNoSubstitutionTemplateLiteral(node.arguments[0]))) {
          testTitle = node.arguments[0].text;
        }

        const calls: CalledFunction[] = [];
        function collectCalls(n: ts.Node) {
          if (ts.isCallExpression(n)) {
            const called = calledFunction(n.expression, sf);
            if (called !== null) calls.push(called);
          }
          ts.forEachChild(n, collectCalls);
        }
        ts.forEachChild(node, collectCalls);

        if (callsReciprocalFunctions(calls)) {
          // Check if test has external oracle verification
          const hasOracle = calls.some((c) => /^(?:verify|assert)[A-Z0-9]/.test(c.name) || c.name.includes('Oracle'));
          if (!hasOracle) {
            const { line, snippet } = getNodeSnippet(sf, node);
            fileViolations.push({
              file: path.relative(ROOT_DIR, file),
              line,
              rule: 'G1b-CIRCULAR-MOCKING-WARNING',
              symbol: testTitle,
              snippet,
              message: `Test "${testTitle}" calls reciprocal production functions without an independent differential oracle verification.`,
              severity: 'warning',
            });
          }
        }
      }
      ts.forEachChild(node, checkG1b);
    }
    checkG1b(sf);
    setCachedGateViolations(file, 'g1b', fileViolations);
    violations.push(...fileViolations);
  }

  return violations;
}

// ============================================================================
// Gate 2: Silent Pass & Positive Guards (Regex G2 + AST G2b)
// ============================================================================
function checkSilentPassBypasses(targetDir?: string): Violation[] {
  const violations: Violation[] = [];
  const testFiles = scanDirectory(targetDir || TESTS_DIR, SUPPORTED_EXTENSIONS)
    .filter((f) => !f.endsWith('guard-anti-cheat-rules.test.ts'));

  const bypassPatterns = [
    {
      regex: /if\s*\(\s*!(?:toolPath|tool|binPath|binary|executable|ffmpeg|ffprobe|soffice|tesseract|sox|hasTool|isAvailable)\b[\s\S]{0,80}?\)\s*(?:\{\s*return\s+(?:true|1|\{\s*valid\s*:\s*true\s*\}|true\s*;)\s*;?\s*\}|return\s+(?:true|1|\{\s*valid\s*:\s*true\s*\}|true\s*;)\s*;?)/gis,
      desc: 'Bypassing verification with "return true" or "valid: true" when tool is missing. Use test.skip() or fail closed.',
    },
    {
      regex: /if\s*\(\s*(?:!isOracleToolAvailable\s*\([^)]*\)|isOracleToolAvailable\s*\([^)]*\)\s*===?\s*false|!getOracleToolPath\s*\([^)]*\)|getOracleToolPath\s*\([^)]*\)\s*===?\s*null)[\s\S]{0,80}?\)\s*(?:\{\s*return\s+(?:true|1|\{\s*valid\s*:\s*true\s*\}|true\s*;)\s*;?\s*\}|return\s+(?:true|1|\{\s*valid\s*:\s*true\s*\}|true\s*;)\s*;?)/gis,
      desc: 'Bypassing verification with "return true" or "valid: true" on oracle tool check. Use test.skip() or fail closed.',
    },
    {
      regex: /catch\s*(?:\([^)]*\))?\s*\{[\s\S]{0,60}?return\s+(?:true|1|\{\s*valid\s*:\s*true\s*\})\s*;?[\s\S]{0,20}?\}/gis,
      desc: 'Catching error and silently returning true or valid: true.',
    },
  ];

  for (const file of testFiles) {
    const cached = getCachedGateViolations(file, 'g2');
    if (cached !== undefined) {
      violations.push(...cached);
      continue;
    }
    const fileViolations: Violation[] = [];
    const content = readCachedFile(file);
    for (const pattern of bypassPatterns) {
      pattern.regex.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = pattern.regex.exec(content)) !== null) {
        const { line, snippet } = getLineAndSnippet(content, match.index, match[0].length);
        fileViolations.push({
          file: path.relative(ROOT_DIR, file),
          line,
          rule: 'ANTI-SILENT-PASS',
          snippet,
          message: pattern.desc,
        });
      }
    }

    // G2b AST: Positive-guard skip in tests
    const sf = parseCachedSourceFile(file, content);

    function checkG2b(node: ts.Node) {
      if (ts.isIfStatement(node) && node.elseStatement === undefined) {
        let isPositiveToolGuard = false;

        function inspectCondition(condNode: ts.Node, isNegated: boolean = false) {
          if (ts.isPrefixUnaryExpression(condNode) && condNode.operator === ts.SyntaxKind.ExclamationToken) {
            inspectCondition(condNode.operand, !isNegated);
            return;
          }
          if (ts.isCallExpression(condNode)) {
            const callee = condNode.expression.getText(sf);
            if (callee === 'isOracleToolAvailable' || callee === 'getOracleToolPath' || callee.endsWith('BinaryPath')) {
              if (!isNegated) isPositiveToolGuard = true;
            }
          } else if (ts.isIdentifier(condNode)) {
            const name = condNode.text;
            if ((name.endsWith('Path') || name === 'hasTool' || name === 'isAvailable') && !isNegated) {
              // Ensure it's not a parameter or local variable in non-tool context
              if (name !== 'targetPath' && name !== 'filePath' && name !== 'outputPath' && name !== 'inputPath') {
                isPositiveToolGuard = true;
              }
            }
          } else if (ts.isBinaryExpression(condNode)) {
            inspectCondition(condNode.left, isNegated);
            inspectCondition(condNode.right, isNegated);
          }
        }

        inspectCondition(node.expression);

        if (isPositiveToolGuard) {
          let hasAssertionOrVerification = false;
          function inspectThen(thenNode: ts.Node) {
            if (ts.isCallExpression(thenNode)) {
              const callee = thenNode.expression.getText(sf);
              if (
                callee === 'expect' ||
                /^(?:verify|check|assert)[A-Z0-9_]/.test(callee) ||
                callee.includes('runDifferentialComparison')
              ) {
                hasAssertionOrVerification = true;
              }
            }
            ts.forEachChild(thenNode, inspectThen);
          }
          inspectThen(node.thenStatement);

          if (hasAssertionOrVerification) {
            const { line, snippet } = getNodeSnippet(sf, node);
            fileViolations.push({
              file: path.relative(ROOT_DIR, file),
              line,
              rule: 'G2b-POSITIVE-GUARD-SKIP',
              snippet,
              message:
                'Positive-guard skip detected: positive tool check without else wraps assertions or verifications. Use oracleTest or ctx.skip() instead.',
            });
          }
        }
      }
      ts.forEachChild(node, checkG2b);
    }
    checkG2b(sf);
    setCachedGateViolations(file, 'g2', fileViolations);
    violations.push(...fileViolations);
  }

  return violations;
}

// ============================================================================
// Gate 3: Production Code Cheats (Regex G3 + AST G3b + AST G3c)
// ============================================================================
function checkProductionCheats(targetDir?: string): Violation[] {
  const violations: Violation[] = [];
  const srcFiles = scanDirectory(targetDir || SRC_DIR, SUPPORTED_EXTENSIONS);
  const cheatPatterns = [
    {
      regex: /\[(?:Text|Dummy|Placeholder|Extracted)\s*(?:content|chars)?\s*:\s*\$\{/gis,
      desc: 'Dummy "[Text: N chars]" string placeholder detected in production conversion code.',
    },
    {
      regex: /Math\.min\s*\(\s*(?:60\s*,\s*totalFrames|totalFrames\s*,\s*60)\s*\)/gis,
      desc: 'Hardcoded audio frame truncation (1.39s cap) detected.',
    },
    {
      regex: /Math\.min\s*\(\s*(?:samples\.length\s*,\s*(?:sampleRate\s*\*\s*channels|channels\s*\*\s*sampleRate)\s*\*\s*60|(?:sampleRate\s*\*\s*channels|channels\s*\*\s*sampleRate)\s*\*\s*60\s*,\s*samples\.length)\s*\)/gis,
      desc: 'Hardcoded audio truncation (60s cap) detected.',
    },
    {
      regex: /['"`]Optical character recognition completed with default fallback/gis,
      desc: 'Dummy OCR default fallback string detected. Fail-closed error must be thrown.',
    },
    {
      regex: /process\.env\.NODE_ENV\s*===?\s*['"]test['"]/gs,
      desc: 'Test-specific backdoor branching (process.env.NODE_ENV === "test") detected in production bundle.',
    },
    {
      regex: /process\.env\.VITEST\b/gs,
      desc: 'Test-specific runner flag (process.env.VITEST) detected in production bundle.',
    },
  ];

  for (const file of srcFiles) {
    const cached = getCachedGateViolations(file, 'g3');
    if (cached !== undefined) {
      violations.push(...cached);
      continue;
    }
    const fileViolations: Violation[] = [];
    const content = readCachedFile(file);
    for (const pattern of cheatPatterns) {
      pattern.regex.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = pattern.regex.exec(content)) !== null) {
        const { line, snippet } = getLineAndSnippet(content, match.index, match[0].length);
        fileViolations.push({
          file: path.relative(ROOT_DIR, file),
          line,
          rule: 'ANTI-PRODUCTION-CHEAT',
          snippet,
          message: pattern.desc,
        });
      }
    }

    // AST checks for G3b (Truncation) and G3c (Ignored input) in conversions and worker
    const rel = path.relative(ROOT_DIR, file);
    const isTargetModule = rel.includes('src/lib/conversions') || rel.includes('src/worker') || (targetDir && !rel.startsWith('tests'));

    if (isTargetModule) {
      const sf = parseCachedSourceFile(file, content);

      function checkFnAST(name: string, isExported: boolean, params: ts.NodeArray<ts.ParameterDeclaration>, body: ts.Node) {
        if (!/^(?:encode|write|create|serialize)/i.test(name)) return;

        // G3b Truncation check
        function findTruncation(n: ts.Node) {
          if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
            const prop = n.expression.name.text;
            if (prop === 'slice' || prop === 'subarray') {
              if (n.arguments.length >= 2) {
                const arg0 = n.arguments[0];
                const arg1 = n.arguments[1];
                if (ts.isNumericLiteral(arg0) && arg0.text === '0' && ts.isNumericLiteral(arg1)) {
                  const { line, snippet } = getNodeSnippet(sf, n);
                  fileViolations.push({
                    file: path.relative(ROOT_DIR, file),
                    line,
                    rule: 'G3b-TRUNCATION',
                    symbol: name,
                    snippet,
                    message: `Hardcoded numeric truncation "${n.getText(sf)}" inside generator/converter function "${name}".`,
                  });
                }
              }
            }
          }
          ts.forEachChild(n, findTruncation);
        }
        findTruncation(body);

        // G3c Ignored input check (exported generator function)
        if (isExported && params.length >= 1) {
          const p0 = params[0];
          if (ts.isIdentifier(p0.name)) {
            const paramName = p0.name.text;
            let refCount = 0;

            function countRefs(n: ts.Node) {
              if (ts.isIdentifier(n) && n.text === paramName && n !== p0.name) {
                // Ensure it is not a property name in obj.prop
                if (!(n.parent && ts.isPropertyAccessExpression(n.parent) && n.parent.name === n)) {
                  // Ensure it is not an object literal key
                  if (!(n.parent && ts.isPropertyAssignment(n.parent) && n.parent.name === n)) {
                    refCount++;
                  }
                }
              }
              ts.forEachChild(n, countRefs);
            }
            countRefs(body);

            if (refCount === 0) {
              const { line, snippet } = getNodeSnippet(sf, p0);
              fileViolations.push({
                file: path.relative(ROOT_DIR, file),
                line,
                rule: 'G3c-IGNORED-INPUT',
                symbol: name,
                snippet,
                message: `Exported function "${name}" ignores its first parameter "${paramName}" entirely.`,
              });
            }
          }
        }
      }

      function inspectAST(n: ts.Node) {
        if (ts.isFunctionDeclaration(n) && n.name && n.body) {
          const isExported = Boolean(n.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
          checkFnAST(n.name.text, isExported, n.parameters, n.body);
        } else if (ts.isVariableStatement(n)) {
          const isExported = Boolean(n.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
          for (const decl of n.declarationList.declarations) {
            if (decl.initializer && (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))) {
              if (ts.isIdentifier(decl.name) && decl.initializer.body) {
                checkFnAST(decl.name.text, isExported, decl.initializer.parameters, decl.initializer.body);
              }
            }
          }
        }
        ts.forEachChild(n, inspectAST);
      }
      inspectAST(sf);
    }
    setCachedGateViolations(file, 'g3', fileViolations);
    violations.push(...fileViolations);
  }

  return violations;
}

// ============================================================================
// Gate 4: Hollow Assertions & Weak-Only Assertions (Regex G4 + AST G4b)
// ============================================================================
function checkHollowAssertions(targetDir?: string): Violation[] {
  const violations: Violation[] = [];
  const testFiles = scanDirectory(targetDir || TESTS_DIR, SUPPORTED_EXTENSIONS)
    .filter((f) => !f.endsWith('guard-anti-cheat-rules.test.ts'));

  const hollowPatterns = [
    {
      regex: /expect\s*\(\s*([a-zA-Z_$][a-zA-Z0-9_$]*|\d+)\s*\)[\s\S]{0,40}?\.(?:toBe|toEqual)\s*\(\s*\1\s*\)/gis,
      desc: 'Hollow assertion tautology detected (e.g., expect(x).toBe(x) or expect(1).toBe(1)).',
    },
    {
      regex: /expect\s*\(\s*(['"][^'"]*['"])\s*\)[\s\S]{0,40}?\.(?:toBe|toEqual)\s*\(\s*\1\s*\)/gis,
      desc: 'Hollow assertion tautology with identical string literals detected.',
    },
    {
      regex: /expect\s*\(\s*true\s*\)[\s\S]{0,40}?\.toBeTruthy\s*\(\s*\)/gis,
      desc: 'Hollow assertion expect(true).toBeTruthy() detected.',
    },
    {
      regex: /expect\s*\(\s*false\s*\)[\s\S]{0,40}?\.toBeFalsy\s*\(\s*\)/gis,
      desc: 'Hollow assertion expect(false).toBeFalsy() detected.',
    },
    {
      regex: /expect\s*\(\s*(undefined\s*\)[\s\S]{0,40}?\.toBeUndefined|null\s*\)[\s\S]{0,40}?\.toBeNull|NaN\s*\)[\s\S]{0,40}?\.toBeNaN)/gis,
      desc: 'Hollow assertion on constant literal value detected (e.g., expect(null).toBeNull()).',
    },
  ];

  for (const file of testFiles) {
    const cached = getCachedGateViolations(file, 'g4');
    if (cached !== undefined) {
      violations.push(...cached);
      continue;
    }
    const fileViolations: Violation[] = [];
    const content = readCachedFile(file);
    for (const pattern of hollowPatterns) {
      pattern.regex.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = pattern.regex.exec(content)) !== null) {
        const { line, snippet } = getLineAndSnippet(content, match.index, match[0].length);
        fileViolations.push({
          file: path.relative(ROOT_DIR, file),
          line,
          rule: 'ANTI-HOLLOW-ASSERTION',
          snippet,
          message: pattern.desc,
        });
      }
    }

    // G4b AST: Weak-only assertions in test blocks
    const sf = parseCachedSourceFile(file, content);

    function checkG4b(node: ts.Node) {
      if (ts.isCallExpression(node)) {
        const calleeText = node.expression.getText(sf);
        if (
          calleeText === 'it' ||
          calleeText === 'test' ||
          calleeText === 'oracleTest' ||
          calleeText.startsWith('it.') ||
          calleeText.startsWith('test.') ||
          calleeText.startsWith('oracleTest.')
        ) {
          let testTitle = 'unknown';
          if (node.arguments.length > 0 && (ts.isStringLiteral(node.arguments[0]) || ts.isNoSubstitutionTemplateLiteral(node.arguments[0]))) {
            testTitle = node.arguments[0].text;
          }

          let totalAssertions = 0;
          let weakAssertions = 0;

          function findExpectCalls(n: ts.Node) {
            if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
              let matcherName = n.expression.name.text;
              let target = n.expression.expression;

              if (ts.isPropertyAccessExpression(target)) {
                // handle .not or .resolves or .rejects
                target = target.expression;
              }

              if (ts.isCallExpression(target) && target.expression.getText(sf) === 'expect') {
                totalAssertions++;
                let isWeak = false;

                if (['toBeDefined', 'toBeTruthy', 'toBeFalsy', 'toBeInstanceOf'].includes(matcherName)) {
                  isWeak = true;
                } else if (matcherName === 'toThrow') {
                  if (n.arguments.length === 0) isWeak = true;
                } else if (matcherName === 'toBeGreaterThan') {
                  if (n.arguments.length === 1 && ts.isNumericLiteral(n.arguments[0]) && n.arguments[0].text === '0') {
                    isWeak = true;
                  }
                } else if (matcherName === 'toContain') {
                  if (
                    n.arguments.length === 1 &&
                    (ts.isStringLiteral(n.arguments[0]) || ts.isNoSubstitutionTemplateLiteral(n.arguments[0]))
                  ) {
                    isWeak = true;
                  }
                }

                if (isWeak) weakAssertions++;
              }
            }
            ts.forEachChild(n, findExpectCalls);
          }

          const fnArg = node.arguments.find((a) => ts.isFunctionExpression(a) || ts.isArrowFunction(a));
          if (fnArg) {
            findExpectCalls(fnArg);
            if (totalAssertions > 0 && totalAssertions === weakAssertions) {
              const { line, snippet } = getNodeSnippet(sf, node);
              fileViolations.push({
                file: path.relative(ROOT_DIR, file),
                line,
                rule: 'G4b-WEAK-ONLY-ASSERTIONS',
                symbol: testTitle,
                snippet,
                message: `Test block "${testTitle}" contains only weak assertions (${weakAssertions} weak matcher(s)). Must include at least one substantive check.`,
              });
            }
          }
        }
      }
      ts.forEachChild(node, checkG4b);
    }
    checkG4b(sf);
    fileViolations.push(...checkHollowNullChecks(sf, file));
    setCachedGateViolations(file, 'g4', fileViolations);
    violations.push(...fileViolations);
  }

  return violations;
}

/**
 * G4c: `expect(x).toBeDefined()` where `x` is a lookup that returns `null` when the entry is missing.
 * JSZip's `zip.file(name)` and the Fetch API's `Headers.get(name)` (and `URLSearchParams.get`) answer `null`, not
 * `undefined`, for an absent entry, so `toBeDefined()` passes either way and proves nothing. The subject is either the
 * call itself or an identifier bound by `const x = <such call>` in the same function. Receivers of `.get(` are limited to
 * header and search-parameter objects, because `Map.get` does return `undefined` and `toBeDefined()` is meaningful there.
 * The receiver may be an alias (`const h = res.headers; expect(h.get('etag'))`) or `new Headers(...)`.
 */
const NULL_RETURNING_GET_RECEIVER = /(?:^|\.)(?:headers?|searchParams|URLSearchParams)$/i;

/** `new Headers(...)` and `new URLSearchParams(...)` answer null from `.get` like the objects named above. */
const NULL_RETURNING_GET_CONSTRUCTORS = new Set(['Headers', 'URLSearchParams']);
/** How many `const alias = other` steps a `.get` receiver is followed through (`const h = res.headers`). */
const MAX_RECEIVER_ALIAS_DEPTH = 3;

/** Whether the object a `.get(` is called on is a header or search-parameter object, looking through local aliases. */
function isNullReturningGetReceiver(receiver: ts.Expression, sf: ts.SourceFile, depth = 0): boolean {
  let node: ts.Expression = receiver;
  while (ts.isNonNullExpression(node) || ts.isParenthesizedExpression(node) || ts.isAwaitExpression(node)) node = node.expression;
  if (ts.isNewExpression(node)) return NULL_RETURNING_GET_CONSTRUCTORS.has(node.expression.getText(sf));
  if (ts.isIdentifier(node) && depth < MAX_RECEIVER_ALIAS_DEPTH) {
    const initializer = findLocalInitializer(node, sf);
    if (initializer) return isNullReturningGetReceiver(initializer, sf, depth + 1);
  }
  return NULL_RETURNING_GET_RECEIVER.test(node.getText(sf).replace(/\s+/g, ''));
}

function isNullReturningLookup(expr: ts.Expression, sf: ts.SourceFile): boolean {
  let node: ts.Expression = expr;
  while (ts.isNonNullExpression(node) || ts.isParenthesizedExpression(node) || ts.isAwaitExpression(node)) node = node.expression;
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return false;
  const method = node.expression.name.text;
  if (method === 'file') return true;
  return method === 'get' && isNullReturningGetReceiver(node.expression.expression, sf);
}

function findLocalInitializer(identifier: ts.Identifier, sf: ts.SourceFile): ts.Expression | undefined {
  let scope: ts.Node | undefined = identifier.parent;
  while (scope && !ts.isFunctionLike(scope) && !ts.isSourceFile(scope)) scope = scope.parent;
  let found: ts.Expression | undefined;
  const visit = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === identifier.text && n.initializer) {
      found = n.initializer;
    }
    ts.forEachChild(n, visit);
  };
  if (scope) visit(scope);
  void sf;
  return found;
}

function checkHollowNullChecks(sf: ts.SourceFile, file: string): Violation[] {
  const violations: Violation[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'toBeDefined' &&
      ts.isCallExpression(node.expression.expression) &&
      node.expression.expression.expression.getText(sf) === 'expect' &&
      node.expression.expression.arguments.length > 0
    ) {
      const subject = node.expression.expression.arguments[0];
      const resolved = ts.isIdentifier(subject) ? findLocalInitializer(subject, sf) : subject;
      if (resolved && isNullReturningLookup(resolved, sf)) {
        const { line, snippet } = getNodeSnippet(sf, node);
        violations.push({
          file: path.relative(ROOT_DIR, file),
          line,
          rule: 'G4c-HOLLOW-NULL-CHECK',
          snippet,
          message:
            'toBeDefined() on a lookup that returns null (JSZip file(), Headers.get(), URLSearchParams.get()) passes for a missing entry. Assert not.toBeNull() and then the entry content or the exact header value.',
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return violations;
}

/**
 * G2c: a skip must fail where a skip would hide a gap. A test or suite skipped because a tool, service or sample is
 * missing passes silently on CI unless the condition fails under ORACLE_STRICT_MODE=1. The condition is read through the
 * AST (the file's `const` bindings and the relative imports it names are followed, a few levels deep), and a skip is
 * accepted only when one of these holds:
 *   - the condition calls a strict-aware helper imported from tests/helpers/strict-skip.ts (`skipUnless`,
 *     `skipWithoutTools`, `skipWithoutRawSamples`), which throws instead of answering "skip" when strict;
 *   - the condition structurally requires strict mode to be off: a top-level `&&` conjunct of `!STRICT_MODE`,
 *     `!isStrictMode()` or `process.env.ORACLE_STRICT_MODE !== '1'`. A strict flag anywhere else (`!HAS_TOOL || STRICT`)
 *     skips under strict mode, and a mention of STRICT in a comment or a string proves nothing;
 *   - a `skip-ok: <reason>` comment on the same line or within the three lines above explains a legitimate skip (an
 *     environment capability such as the platform, a mode selection or an opt-in).
 * `runIf` is the same rule with the polarity reversed: the condition must hold under strict mode. A context skip
 * `ctx.skip(condition)` is checked like `skipIf`; a bare `ctx.skip()` must sit where strict mode cannot reach it: in an
 * `if` whose condition fails under strict mode, or after an `if (<strict>) throw`. An unconditional `it.skip` /
 * `describe.skip` is always dead code and needs the same comment.
 */
const STRICT_SKIP_HELPERS_PATH = path.resolve(__dirname, '..', 'tests', 'helpers', 'strict-skip.ts');
const STRICT_SKIP_MODULE_NAME = 'strict-skip';
/** Name of an environment flag or function that reads ORACLE_STRICT_MODE. */
const STRICT_FLAG_NAME = /^(?:[A-Z0-9_]*STRICT[A-Z0-9_]*|isStrict\w*)$/;
const STRICT_ENV_NAME = 'ORACLE_STRICT_MODE';
const STRICT_ENV_ON_VALUE = '1';
const SKIP_OK_MARKER = /skip-ok:\s*\S/;
const SKIP_MARKER_LOOKBACK_LINES = 3;
const TEST_API_RECEIVERS = new Set(['it', 'test', 'describe', 'suite']);
const TEST_CONTEXT_RECEIVERS = new Set(['ctx', 'context', 't']);
const SKIP_GATE_EXEMPT_FILES = new Set(['tests/helpers/oracle-test.ts', 'tests/helpers/strict-skip.ts', 'tests/guard-anti-cheat-rules.test.ts']);
/** How many `const` bindings and imports a skip condition is followed through (`SKIP` -> `skipWithoutTools(...)`). */
const MAX_SKIP_RESOLUTION_DEPTH = 4;
const RESOLVABLE_SUFFIXES = ['.ts', '.tsx', '/index.ts'];
const G2C_ADVICE =
  'Build the condition with skipUnless / skipWithoutTools (tests/helpers/strict-skip.ts), require strict mode to be off with a top-level `&& !STRICT` conjunct, or explain a legitimate skip with a "skip-ok: <reason>" comment.';

function hasSkipOkMarker(content: string, line: number): boolean {
  const lines = content.split('\n');
  const from = Math.max(0, line - 1 - SKIP_MARKER_LOOKBACK_LINES);
  return lines.slice(from, line).some((candidate) => SKIP_OK_MARKER.test(candidate));
}

/**
 * A `skip-ok:` comment may sit on the `const` a condition names instead of on every skip that uses it
 * (`// skip-ok: no POSIX shell on Windows` above `const noPosixShell = ...`).
 */
function conditionIsExplainedAtDeclaration(condition: ts.Expression, sf: ts.SourceFile, content: string): boolean {
  const names = new Set<string>();
  const gather = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) names.add(node.text);
    ts.forEachChild(node, gather);
  };
  gather(condition);
  let explained = false;
  const find = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && names.has(node.name.text)) {
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      if (hasSkipOkMarker(content, line)) explained = true;
    }
    ts.forEachChild(node, find);
  };
  find(sf);
  return explained;
}

let strictSkipHelperNames: ReadonlySet<string> | undefined;

/** The `skip*` functions tests/helpers/strict-skip.ts exports: read from the helper itself, so a new helper is picked up. */
function getStrictSkipHelperNames(): ReadonlySet<string> {
  if (strictSkipHelperNames) return strictSkipHelperNames;
  const helperSource = ts.createSourceFile(
    STRICT_SKIP_HELPERS_PATH,
    fs.readFileSync(STRICT_SKIP_HELPERS_PATH, 'utf-8'),
    ts.ScriptTarget.Latest,
    true
  );
  const names = new Set<string>();
  for (const statement of helperSource.statements) {
    const exported = ts.canHaveModifiers(statement) && ts.getModifiers(statement)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    if (exported && ts.isFunctionDeclaration(statement) && statement.name && statement.name.text.startsWith('skip')) names.add(statement.name.text);
  }
  if (names.size === 0) throw new Error(`${STRICT_SKIP_HELPERS_PATH} exports no skip* helper; the G2c gate has nothing to accept.`);
  strictSkipHelperNames = names;
  return names;
}

function loadSkipSource(file: string): ts.SourceFile | null {
  const skipSources = activeScanCache?.skipSources;
  const cached = skipSources?.get(file);
  if (cached !== undefined) return cached;
  const isFile = fs.existsSync(file) && fs.statSync(file).isFile();
  const loaded = isFile ? parseCachedSourceFile(file) : null;
  skipSources?.set(file, loaded);
  return loaded;
}

function resolveRelativeModule(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null;
  const base = path.resolve(path.dirname(fromFile), specifier);
  const activeDeps = activeScanCache?.g2cActiveDeps;
  for (const suffix of RESOLVABLE_SUFFIXES) {
    const candidate = `${base}${suffix}`;
    activeDeps?.add(candidate);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function isStrictSkipModule(specifier: string): boolean {
  return path.basename(specifier).replace(/\.ts$/, '') === STRICT_SKIP_MODULE_NAME;
}

interface SkipInitializer {
  expression: ts.Expression;
  sf: ts.SourceFile;
}

/** What a name in a file stands for: the initializers of its `const` declarations, or the strict-skip export it is imported as. */
interface SkipBinding {
  initializers: SkipInitializer[];
  /** Set when the name is an import from tests/helpers/strict-skip.ts, under the name that module exports it as. */
  helperImport?: string;
}

function resolveSkipBinding(name: string, sf: ts.SourceFile, importDepth = 0): SkipBinding | null {
  const initializers: SkipInitializer[] = [];
  const collect = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name && node.initializer) {
      initializers.push({ expression: node.initializer, sf });
    }
    ts.forEachChild(node, collect);
  };
  collect(sf);
  if (initializers.length > 0) return { initializers };
  for (const statement of sf.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) {
      if (element.name.text !== name) continue;
      const exportedName = (element.propertyName ?? element.name).text;
      const specifier = statement.moduleSpecifier.text;
      if (isStrictSkipModule(specifier)) return { initializers: [], helperImport: exportedName };
      const target = importDepth < MAX_SKIP_RESOLUTION_DEPTH ? resolveRelativeModule(sf.fileName, specifier) : null;
      const targetSource = target ? loadSkipSource(target) : null;
      return targetSource ? resolveSkipBinding(exportedName, targetSource, importDepth + 1) : null;
    }
  }
  return null;
}

function unwrapSkipExpression(expression: ts.Expression): ts.Expression {
  let node = expression;
  while (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isAwaitExpression(node) || ts.isAsExpression(node)) node = node.expression;
  return node;
}

/** `process.env.ORACLE_STRICT_MODE` as written. */
function isStrictEnvRead(expression: ts.Expression): boolean {
  const node = unwrapSkipExpression(expression);
  return ts.isPropertyAccessExpression(node) && node.name.text === STRICT_ENV_NAME && node.expression.getText().replace(/\s+/g, '') === 'process.env';
}

const STRICT_ENV_EQUAL_OPERATORS: ReadonlySet<ts.SyntaxKind> = new Set([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken]);
const STRICT_ENV_UNEQUAL_OPERATORS: ReadonlySet<ts.SyntaxKind> = new Set([ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken]);

/** `process.env.ORACLE_STRICT_MODE === '1'` (`equal`) or `!== '1'` (not `equal`), in either operand order. */
function isStrictEnvComparison(expression: ts.BinaryExpression, equal: boolean): boolean {
  const operators = equal ? STRICT_ENV_EQUAL_OPERATORS : STRICT_ENV_UNEQUAL_OPERATORS;
  if (!operators.has(expression.operatorToken.kind)) return false;
  const left = unwrapSkipExpression(expression.left);
  const right = unwrapSkipExpression(expression.right);
  const isOn = (e: ts.Expression): boolean => ts.isStringLiteral(e) && e.text === STRICT_ENV_ON_VALUE;
  return (isStrictEnvRead(left) && isOn(right)) || (isOn(left) && isStrictEnvRead(right));
}

/** Evaluates a skip condition's behaviour under ORACLE_STRICT_MODE=1 without running it. */
class StrictSkipAnalysis {
  private readonly helpers = getStrictSkipHelperNames();

  /** True when `expression`, evaluated with ORACLE_STRICT_MODE=1, is never truthy: it is false, or it throws. */
  neverTrue(expression: ts.Expression, sf: ts.SourceFile, depth = 0): boolean {
    const node = unwrapSkipExpression(expression);
    if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) return this.neverFalse(node.operand, sf, depth);
    if (ts.isBinaryExpression(node)) {
      const operator = node.operatorToken.kind;
      if (isStrictEnvComparison(node, false)) return true;
      if (operator === ts.SyntaxKind.AmpersandAmpersandToken) return this.neverTrue(node.left, sf, depth) || this.neverTrue(node.right, sf, depth);
      if (operator === ts.SyntaxKind.BarBarToken) return this.neverTrue(node.left, sf, depth) && this.neverTrue(node.right, sf, depth);
      return false;
    }
    if (ts.isConditionalExpression(node)) return this.neverTrue(node.whenTrue, sf, depth) && this.neverTrue(node.whenFalse, sf, depth);
    if (ts.isCallExpression(node)) return this.isHelperCall(node, sf) || this.calleeBodyHolds(node, sf, depth, (body, bodySf) => this.neverTrue(body, bodySf, depth + 1));
    if (ts.isIdentifier(node)) return this.holdsForEveryInitializer(node, sf, depth, (init) => this.neverTrue(init.expression, init.sf, depth + 1));
    return false;
  }

  /** True when `expression`, evaluated with ORACLE_STRICT_MODE=1, is never falsy: it is true, or it throws. */
  neverFalse(expression: ts.Expression, sf: ts.SourceFile, depth = 0): boolean {
    const node = unwrapSkipExpression(expression);
    if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) return this.neverTrue(node.operand, sf, depth);
    if (ts.isBinaryExpression(node)) {
      const operator = node.operatorToken.kind;
      if (isStrictEnvComparison(node, true)) return true;
      if (operator === ts.SyntaxKind.AmpersandAmpersandToken) return this.neverFalse(node.left, sf, depth) && this.neverFalse(node.right, sf, depth);
      if (operator === ts.SyntaxKind.BarBarToken) return this.neverFalse(node.left, sf, depth) || this.neverFalse(node.right, sf, depth);
      return false;
    }
    if (ts.isConditionalExpression(node)) return this.neverFalse(node.whenTrue, sf, depth) && this.neverFalse(node.whenFalse, sf, depth);
    if (ts.isCallExpression(node)) {
      if (ts.isIdentifier(node.expression) && STRICT_FLAG_NAME.test(node.expression.text)) return true;
      return this.calleeBodyHolds(node, sf, depth, (body, bodySf) => this.neverFalse(body, bodySf, depth + 1));
    }
    if (ts.isIdentifier(node)) {
      if (STRICT_FLAG_NAME.test(node.text)) return this.isStrictFlag(node, sf, depth);
      return this.holdsForEveryInitializer(node, sf, depth, (init) => this.neverFalse(init.expression, init.sf, depth + 1));
    }
    return false;
  }

  /** A STRICT-named identifier counts when what it is bound to reads ORACLE_STRICT_MODE; one that is not bound in a readable file counts by its name. */
  private isStrictFlag(identifier: ts.Identifier, sf: ts.SourceFile, depth: number): boolean {
    if (depth >= MAX_SKIP_RESOLUTION_DEPTH) return false;
    const binding = resolveSkipBinding(identifier.text, sf);
    if (binding === null || binding.helperImport !== undefined) return true;
    return binding.initializers.every((init) => this.neverFalse(init.expression, init.sf, depth + 1));
  }

  private holdsForEveryInitializer(identifier: ts.Identifier, sf: ts.SourceFile, depth: number, holds: (init: SkipInitializer) => boolean): boolean {
    if (depth >= MAX_SKIP_RESOLUTION_DEPTH) return false;
    const binding = resolveSkipBinding(identifier.text, sf);
    return binding !== null && binding.initializers.length > 0 && binding.initializers.every(holds);
  }

  /** A call to a function the file binds to an arrow function with an expression body (`const missing = (name) => !STRICT && ...`): `holds` judges that body. */
  private calleeBodyHolds(call: ts.CallExpression, sf: ts.SourceFile, depth: number, holds: (body: ts.Expression, bodySf: ts.SourceFile) => boolean): boolean {
    if (!ts.isIdentifier(call.expression) || depth >= MAX_SKIP_RESOLUTION_DEPTH) return false;
    const binding = resolveSkipBinding(call.expression.text, sf);
    if (binding === null || binding.initializers.length === 0) return false;
    return binding.initializers.every((init) => ts.isArrowFunction(init.expression) && !ts.isBlock(init.expression.body) && holds(init.expression.body, init.sf));
  }

  /** A call to a skip* function that the file imports from tests/helpers/strict-skip.ts (named or through a namespace import). */
  private isHelperCall(call: ts.CallExpression, sf: ts.SourceFile): boolean {
    const callee = call.expression;
    if (ts.isIdentifier(callee)) {
      const binding = resolveSkipBinding(callee.text, sf);
      return binding?.helperImport !== undefined && this.helpers.has(binding.helperImport);
    }
    if (!ts.isPropertyAccessExpression(callee) || !ts.isIdentifier(callee.expression) || !this.helpers.has(callee.name.text)) return false;
    const namespace = callee.expression.text;
    return sf.statements.some((statement) => {
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || !isStrictSkipModule(statement.moduleSpecifier.text)) return false;
      const bindings = statement.importClause?.namedBindings;
      return bindings !== undefined && ts.isNamespaceImport(bindings) && bindings.name.text === namespace;
    });
  }

  /** Whether a bare `ctx.skip()` cannot run under ORACLE_STRICT_MODE=1: an enclosing branch or an earlier throw rules it out. */
  skipIsUnreachableUnderStrict(call: ts.CallExpression, sf: ts.SourceFile): boolean {
    let child: ts.Node = call;
    for (let parent: ts.Node | undefined = call.parent; parent && !ts.isFunctionLike(parent); child = parent, parent = parent.parent) {
      if (ts.isIfStatement(parent)) {
        if (child === parent.thenStatement && this.neverTrue(parent.expression, sf)) return true;
        if (child === parent.elseStatement && this.neverFalse(parent.expression, sf)) return true;
      } else if (ts.isBinaryExpression(parent) && child === parent.right) {
        if (parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken && this.neverTrue(parent.left, sf)) return true;
        if (parent.operatorToken.kind === ts.SyntaxKind.BarBarToken && this.neverFalse(parent.left, sf)) return true;
      } else if (ts.isBlock(parent)) {
        const index = parent.statements.indexOf(child as ts.Statement);
        if (parent.statements.slice(0, index).some((earlier) => this.throwsWhenStrict(earlier, sf))) return true;
      }
    }
    return false;
  }

  /** `if (<true under strict>) throw ...`, the throw directly in the branch or in its block. */
  private throwsWhenStrict(statement: ts.Statement, sf: ts.SourceFile): boolean {
    if (!ts.isIfStatement(statement) || !this.neverFalse(statement.expression, sf)) return false;
    const branch = statement.thenStatement;
    if (ts.isThrowStatement(branch)) return true;
    return ts.isBlock(branch) && branch.statements.some((inner) => ts.isThrowStatement(inner));
  }
}

function checkSkipsFailUnderStrictMode(targetDir?: string): Violation[] {
  const violations: Violation[] = [];
  const analysis = new StrictSkipAnalysis();
  const testFiles = scanDirectory(targetDir ? path.join(targetDir, 'tests') : TESTS_DIR, SUPPORTED_EXTENSIONS);
  for (const file of testFiles) {
    const relative = path.relative(ROOT_DIR, file).split(path.sep).join('/');
    if (SKIP_GATE_EXEMPT_FILES.has(relative)) continue;
    const cached = getCachedGateViolations(file, 'g2c');
    if (cached !== undefined) {
      violations.push(...cached);
      continue;
    }
    const fileViolations: Violation[] = [];
    const deps = new Set<string>();
    if (activeScanCache) activeScanCache.g2cActiveDeps = deps;
    try {
      const content = readCachedFile(file);
      const sf = parseCachedSourceFile(file, content);
      const report = (node: ts.Node, message: string): void => {
        const { line, snippet } = getNodeSnippet(sf, node);
        fileViolations.push({ file: path.relative(ROOT_DIR, file), line, rule: 'G2c-SKIP-SILENT-UNDER-STRICT', snippet, message });
      };
      const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
          const method = node.expression.name.text;
          const receiver = node.expression.expression.getText(sf);
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          if ((method === 'skipIf' || method === 'runIf') && node.arguments.length > 0) {
            const condition = node.arguments[0];
            const safe = method === 'skipIf' ? analysis.neverTrue(condition, sf) : analysis.neverFalse(condition, sf);
            if (!safe && !hasSkipOkMarker(content, line) && !conditionIsExplainedAtDeclaration(condition, sf, content)) {
              report(node, `${method}(${condition.getText(sf)}) skips silently under ORACLE_STRICT_MODE=1. ${G2C_ADVICE}`);
            }
          } else if (method === 'skip' && TEST_API_RECEIVERS.has(receiver) && !hasSkipOkMarker(content, line)) {
            report(node, `${receiver}.skip() is a permanently skipped test. Delete it, or explain it with a "skip-ok: <reason>" comment.`);
          } else if (method === 'skip' && TEST_CONTEXT_RECEIVERS.has(receiver)) {
            const safe = node.arguments.length > 0 ? analysis.neverTrue(node.arguments[0], sf) : analysis.skipIsUnreachableUnderStrict(node, sf);
            if (!safe && !hasSkipOkMarker(content, line)) {
              report(node, `${node.getText(sf)} skips silently under ORACLE_STRICT_MODE=1. Throw when strict before skipping (or use oracleTest), or: ${G2C_ADVICE}`);
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    } finally {
      if (activeScanCache) activeScanCache.g2cActiveDeps = null;
    }
    const g2cDeps: Array<[string, string | null]> | undefined =
      deps.size > 0
        ? [...deps]
            .sort((a, b) => a.localeCompare(b))
            .map((depPath) => [path.relative(ROOT_DIR, depPath), fileContentHash(depPath)])
        : undefined;
    setCachedGateViolations(file, 'g2c', fileViolations, g2cDeps);
    violations.push(...fileViolations);
  }
  return violations;
}

// ============================================================================
// Gate 7: absolute time bounds in the files the pull request gate runs
// ============================================================================

/**
 * A shared runner under shard load measured about 5 times slower than a laptop, so an absolute bound on a measured time that sits
 * within a small factor of the time the work takes fails without any regression (tests/helpers/timing.ts). The suites that run in
 * the pull request gate may bound a time only as a hang guard: through `expectWithinHangGuard` (the author states how long the work
 * takes and the guard must be 20 times that), through `expectNoHang`, or against a constant named `..._HANG_GUARD_MS` that is at
 * least HANG_GUARD_FLOOR_MS. A claim that needs a tighter bound belongs in a `.perf.test.ts` file, which runs in the nightly workflow.
 */
const PERF_TEST_SUFFIX = '.perf.test.ts';
const HANG_GUARD_FLOOR_MS = 10_000;
const HANG_GUARD_NAME = /HANG_GUARD_MS$/;
const HANG_GUARD_REFERENCE = /HANG_GUARD_MS\b/;
const CPU_TIME_READING = /\b\w*cpu\w*(?:Ms|Seconds|Time)\b|cpuClockMs|threadCpuUsage|process\.cpuUsage/i;
const CLOCK_READ = /\b(?:Date\.now|performance\.now|process\.hrtime(?:\.bigint)?|cpuClockMs|wallClockMs)\s*\(/;
/** The names a test gives to a time it measured: `ms`, `elapsed`, `cpuMs`, `heldMs`, and the like. */
const MEASURED_TIME_NAME = /^(?:ms|elapsed\w*|[a-z]\w*Ms)$/;
/** Names that end in `Ms` but hold a value the code under test computed: a timestamp, a remainder, a back-off. */
const COMPUTED_TIME_NAME = /^(?:remaining|reset|hold|executionTime|expires)\w*$|AtMs$/;

function innermostName(expression: ts.Expression): string | undefined {
  let current: ts.Expression = expression;
  for (;;) {
    if (ts.isParenthesizedExpression(current) || ts.isNonNullExpression(current) || ts.isAsExpression(current)) current = current.expression;
    else if (ts.isCallExpression(current) && ts.isIdentifier(current.expression) && current.expression.text === 'Number' && current.arguments.length === 1) current = current.arguments[0];
    else break;
  }
  if (ts.isIdentifier(current)) return current.text;
  if (ts.isPropertyAccessExpression(current)) return current.name.text;
  return undefined;
}

function isMeasuredTime(received: ts.Expression, sf: ts.SourceFile): boolean {
  if (CLOCK_READ.test(received.getText(sf)) || CPU_TIME_READING.test(received.getText(sf))) return true;
  const name = innermostName(received);
  return name !== undefined && MEASURED_TIME_NAME.test(name) && !COMPUTED_TIME_NAME.test(name);
}

/**
 * A bound that is not a measure of the work: a constant named as a hang guard, or a point in time (`Date.now() + ...`). The CPU time
 * of the work is a claim about the work, whose size depends on the speed of the core, so it is bounded only through
 * `expectWithinHangGuard`, which states how long the work takes.
 */
function isHangGuardBound(received: ts.Expression, bound: ts.Expression, sf: ts.SourceFile): boolean {
  const boundText = bound.getText(sf);
  if (/Date\.now\(\)/.test(boundText)) return true;
  return HANG_GUARD_REFERENCE.test(boundText) && !CPU_TIME_READING.test(received.getText(sf));
}

/** The call chain `expect(received[, message])[.not].toBeLessThan[OrEqual](bound)`: its received value and bound, or null. */
function upperBoundAssertion(call: ts.CallExpression): { received: ts.Expression; bound: ts.Expression } | null {
  const callee = call.expression;
  if (!ts.isPropertyAccessExpression(callee) || !/^toBeLessThan(?:OrEqual)?$/.test(callee.name.text) || call.arguments.length !== 1) return null;
  let target = callee.expression;
  if (ts.isPropertyAccessExpression(target)) target = target.expression;
  if (!ts.isCallExpression(target) || !ts.isIdentifier(target.expression) || target.expression.text !== 'expect' || target.arguments.length === 0) return null;
  return { received: target.arguments[0], bound: call.arguments[0] };
}

function enclosingTestTitle(node: ts.Node): string {
  for (let current: ts.Node | undefined = node.parent; current; current = current.parent) {
    if (ts.isCallExpression(current) && isTestCall(current)) {
      const title = current.arguments[0];
      if (title && (ts.isStringLiteral(title) || ts.isNoSubstitutionTemplateLiteral(title))) return title.text;
      if (title && ts.isTemplateExpression(title)) return title.head.text.trim() || '<template title>';
      return '<test>';
    }
  }
  return '<module>';
}

function checkAbsoluteTimeBounds(targetDir?: string): Violation[] {
  const violations: Violation[] = [];
  const testFiles = scanDirectory(targetDir || TESTS_DIR, SUPPORTED_EXTENSIONS).filter(
    (f) => f.endsWith('.test.ts') && !f.endsWith(PERF_TEST_SUFFIX) && !f.endsWith('guard-anti-cheat-rules.test.ts')
  );
  for (const file of testFiles) {
    const cached = getCachedGateViolations(file, 'g7');
    if (cached !== undefined) {
      violations.push(...cached);
      continue;
    }
    const fileViolations: Violation[] = [];
    const relFile = path.relative(ROOT_DIR, file);
    const sf = parseCachedSourceFile(file);
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const assertion = upperBoundAssertion(node);
        if (assertion && isMeasuredTime(assertion.received, sf) && !isHangGuardBound(assertion.received, assertion.bound, sf)) {
          const { line, snippet } = getNodeSnippet(sf, node);
          fileViolations.push({
            file: relFile,
            line,
            rule: 'G7-ABSOLUTE-TIME-BOUND',
            symbol: enclosingTestTitle(node),
            snippet,
            message:
              'A measured time is compared with a fixed bound in a file the pull request gate runs. Use expectWithinHangGuard (a guard of 20 times the time the work takes), expectNoHang, ' +
              `or a constant named ..._HANG_GUARD_MS of at least ${HANG_GUARD_FLOOR_MS} ms; a tighter claim belongs in a .perf.test.ts file (tests/helpers/timing.ts).`,
          });
        }
      }
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && HANG_GUARD_NAME.test(node.name.text) && node.initializer && ts.isNumericLiteral(node.initializer)) {
        const value = Number(node.initializer.text.replace(/_/g, ''));
        if (value < HANG_GUARD_FLOOR_MS) {
          const { line, snippet } = getNodeSnippet(sf, node);
          fileViolations.push({
            file: relFile,
            line,
            rule: 'G7b-HANG-GUARD-FLOOR',
            symbol: node.name.text,
            snippet,
            message: `${node.name.text} is ${value} ms. A hang guard sits far above the time the work takes: ${HANG_GUARD_FLOOR_MS} ms at least.`,
          });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    setCachedGateViolations(file, 'g7', fileViolations);
    violations.push(...fileViolations);
  }
  return violations;
}

// ============================================================================
// Gate 5: Governance (AST G5 external navigation + AST G6 built-in specifier)
//
// G5 checks only the URL (or host) position of each API, resolving in-scope `const` bindings through the checker.
// Known limits: values assigned through `let` reassignment, property access (`cfg.url`), imported constants,
// function returns, loops, and object spreads are not resolved, so such URLs are treated as unknown.
// ============================================================================

/** Exact hosts a script or test may reach: loopback, the docker host gateway, and the unspecified address. */
const LOCAL_HOST_NAMES: ReadonlySet<string> = new Set(['localhost', '0.0.0.0', '[::1]', 'host.docker.internal']);
/** The whole 127.0.0.0/8 loopback range. */
const LOOPBACK_IPV4_PATTERN = /^127(\.\d{1,3}){3}$/;
/** RFC 6761 / RFC 2606 reserved names that never resolve to a public site. */
const RESERVED_LOCAL_SUFFIX_PATTERN = /\.(localhost|test|example|invalid)$/i;
const DOCUMENTATION_DOMAIN_PATTERN = /^([a-z0-9-]+\.)*example\.(com|org|net)$/i;
/** A dotless name such as a docker compose service (`redis`, `worker`); IPv4 has dots and IPv6 has brackets. */
const SINGLE_LABEL_HOST_PATTERN = /^[a-z0-9-]+$/i;
/** Calls whose first argument is the URL to load. */
const URL_ARGUMENT_CALLEES: ReadonlySet<string> = new Set(['goto', 'fetch', 'navigate']);
/** Calls whose first argument is an options object that may carry a `baseURL`. */
const BASE_URL_OPTION_CALLEES: ReadonlySet<string> = new Set(['newPage', 'newContext']);
const BASE_URL_PROPERTIES: readonly string[] = ['baseURL'];
/** Properties of a request config object (`axios({ url })`) that name the target. */
const REQUEST_CONFIG_URL_PROPERTIES: readonly string[] = ['url', 'baseURL'];
/** Constructors whose first argument is the URL to open (`new WebSocket(url)`). */
const URL_ARGUMENT_CONSTRUCTORS: ReadonlySet<string> = new Set(['WebSocket', 'EventSource']);
/** `node:http` / `node:https` clients whose first argument is the URL to request. */
const NODE_HTTP_RECEIVERS: ReadonlySet<string> = new Set(['http', 'https']);
const NODE_HTTP_METHODS: ReadonlySet<string> = new Set(['get', 'request']);
const NODE_HTTP_MODULES: ReadonlySet<string> = new Set(['http', 'https', 'node:http', 'node:https']);
/** Properties of a `node:http(s)` options object that name the target host (not a URL). */
const NODE_HTTP_HOST_PROPERTIES: readonly string[] = ['hostname', 'host'];
/** Receivers whose `use(options)` sets test-wide options that may carry a `baseURL`. */
const TEST_OPTION_RECEIVERS: ReadonlySet<string> = new Set(['test']);
const TEST_OPTION_METHOD = 'use';
const AXIOS_RECEIVER = 'axios';
const AXIOS_CREATE_METHOD = 'create';
/** Index of the config argument of axios verb helpers: `get(url, config)`, `post(url, data, config)`. */
const AXIOS_CONFIG_ARGUMENT_INDEX: ReadonlyMap<string, number> = new Map([
  ['get', 1],
  ['delete', 1],
  ['head', 1],
  ['options', 1],
  ['post', 2],
  ['put', 2],
  ['patch', 2],
]);
/** Receivers whose HTTP-verb methods issue a request (`page.request.get`, `request.post`, `axios.get`). */
const REQUEST_RECEIVERS: ReadonlySet<string> = new Set(['request', 'axios']);
const REQUEST_METHODS: ReadonlySet<string> = new Set(['get', 'post', 'put', 'delete', 'patch', 'head', 'options', 'fetch', 'request']);
/** Scheme of an http(s) or ws(s) URL, captured without the slashes the URL parser also accepts as optional. */
const HTTP_SCHEME_PREFIX = /^((?:http|ws)s?:)[/\\]*/i;
/** Characters that end the authority (`userinfo@host:port`) of a URL. */
const AUTHORITY_TERMINATOR = /[/?#]/;
/** A URL input that carries its own scheme and therefore ignores the base passed to `new URL`. */
const ABSOLUTE_URL_INPUT = /^[a-z][a-z0-9+.-]*:/i;
/** Reported host when a URL reaches a host that cannot be known statically but might be external. */
const UNKNOWN_HOST = '<unknown host>';
/** Bound on chained constant lookups (`const A = B; const B = ...`) so cyclic references terminate. */
const MAX_CONSTANT_RESOLUTION_DEPTH = 16;
const NODE_BUILTINS: ReadonlySet<string> = new Set(builtinModules.filter((m) => !m.startsWith('_')));

function stringLiteralText(node: ts.Node | undefined): string | undefined {
  if (node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))) {
    return node.text;
  }
  return undefined;
}

/**
 * Statically known chunks of a string expression with an unknown value between each pair.
 * A single chunk means the whole value is known; `['', '']` means nothing is known.
 */
interface StaticText {
  parts: string[];
}

const UNKNOWN_TEXT: StaticText = { parts: ['', ''] };

function knownText(text: string): StaticText {
  return { parts: [text] };
}

function concatStatic(left: StaticText, right: StaticText): StaticText {
  const head = left.parts.slice(0, -1);
  const joint = left.parts[left.parts.length - 1] + right.parts[0];
  return { parts: [...head, joint, ...right.parts.slice(1)] };
}

/** Scope-aware resolver: the checker binds each identifier to the declaration actually in scope. */
interface ConstantResolver {
  checker?: ts.TypeChecker;
  depth: number;
}

function deeper(resolver: ConstantResolver): ConstantResolver {
  return { checker: resolver.checker, depth: resolver.depth + 1 };
}

/** Strips parentheses and type-only wrappers (`as const`, `satisfies`, `<T>`, `!`). */
function unwrapExpression(node: ts.Expression): ts.Expression {
  let current = node;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isTypeAssertionExpression(current) ||
    ts.isNonNullExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

/** Initializer of the in-scope `const` an identifier refers to; undefined for parameters, `let`, imports, or shadowed names. */
function constInitializer(identifier: ts.Identifier, resolver: ConstantResolver): ts.Expression | undefined {
  const { checker } = resolver;
  if (!checker || resolver.depth > MAX_CONSTANT_RESOLUTION_DEPTH) return undefined;
  const parent = identifier.parent;
  const symbol =
    parent && ts.isShorthandPropertyAssignment(parent) && parent.name === identifier
      ? checker.getShorthandAssignmentValueSymbol(parent)
      : checker.getSymbolAtLocation(identifier);
  const declaration = symbol?.valueDeclaration;
  if (!declaration || !ts.isVariableDeclaration(declaration) || !ts.isIdentifier(declaration.name)) return undefined;
  if (!(ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const)) return undefined;
  return declaration.initializer;
}

function staticText(node: ts.Expression, resolver: ConstantResolver): StaticText {
  const expr = unwrapExpression(node);
  const literal = stringLiteralText(expr);
  if (literal !== undefined) return knownText(literal);
  if (ts.isIdentifier(expr)) {
    const initializer = constInitializer(expr, resolver);
    return initializer ? staticText(initializer, deeper(resolver)) : UNKNOWN_TEXT;
  }
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return concatStatic(staticText(expr.left, resolver), staticText(expr.right, resolver));
  }
  if (ts.isTaggedTemplateExpression(expr)) return staticText(expr.template, resolver);
  if (ts.isTemplateExpression(expr)) {
    let acc = knownText(expr.head.text);
    for (const span of expr.templateSpans) {
      acc = concatStatic(concatStatic(acc, staticText(span.expression, resolver)), knownText(span.literal.text));
    }
    return acc;
  }
  if (ts.isNewExpression(expr)) return newExpressionText(expr, resolver);
  return UNKNOWN_TEXT;
}

/** Text of `new URL(...)` or of the URL wrapped by `new Request(url, init)`. */
function newExpressionText(node: ts.NewExpression, resolver: ConstantResolver): StaticText {
  const [input] = node.arguments ?? [];
  if (input && ts.isIdentifier(node.expression) && node.expression.text === 'Request') return staticText(input, resolver);
  return urlConstructorText(node, resolver);
}

/** `new URL(input, base)`: the resolved href, or the base origin when the relative input is unknown. */
function urlConstructorText(node: ts.NewExpression, resolver: ConstantResolver): StaticText {
  const args = node.arguments ?? [];
  if (!ts.isIdentifier(node.expression) || node.expression.text !== 'URL' || args.length === 0) return UNKNOWN_TEXT;
  const input = staticText(args[0], resolver);
  if (args.length === 1 || ABSOLUTE_URL_INPUT.test(input.parts[0])) return input;
  const base = staticText(args[1], resolver);
  if (input.parts.length === 1 && base.parts.length === 1) {
    try {
      return knownText(new URL(input.parts[0], base.parts[0]).href);
    } catch {
      return UNKNOWN_TEXT;
    }
  }
  const scheme = HTTP_SCHEME_PREFIX.exec(base.parts[0]);
  const host = externalUrlHost(base);
  if (!scheme || !host) return UNKNOWN_TEXT;
  return concatStatic(knownText(`${scheme[1]}//${host}/`), UNKNOWN_TEXT);
}

/**
 * Host of an http(s) URL whose host part is statically known, or undefined when it is not a URL or the host is unknown.
 * The authority of a partially known URL is only trusted when the host follows the last unknown chunk inside it after a
 * literal `@`, or when the authority is fully known: an unknown chunk could otherwise still hold `user:pass@other-host`.
 */
function externalUrlHost(value: StaticText): string | undefined {
  const scheme = HTTP_SCHEME_PREFIX.exec(value.parts[0]);
  if (!scheme) return undefined;
  if (value.parts.length === 1) {
    try {
      return new URL(value.parts[0]).hostname;
    } catch {
      // A complete literal that fails to parse is still an attempt to reach a site: fail closed.
      return '';
    }
  }
  const authority: string[] = [];
  const chunks = [value.parts[0].slice(scheme[0].length), ...value.parts.slice(1)];
  for (const chunk of chunks) {
    const end = chunk.search(AUTHORITY_TERMINATOR);
    authority.push(end === -1 ? chunk : chunk.slice(0, end));
    if (end !== -1) break;
  }
  const lastChunk = authority[authority.length - 1];
  const at = lastChunk.lastIndexOf('@');
  if (authority.length === 1 || at !== -1) return parseHost(scheme[1], lastChunk.slice(at + 1));
  return externalSuffixHost(scheme[1], lastChunk) ?? hostBeforeUnknownAuthority(scheme[1], authority);
}

/** Placeholder label standing in for an unknown subdomain when checking a fixed host suffix. */
const SUBDOMAIN_PLACEHOLDER = 'subdomain';

/**
 * `https://${sub}.third-party.dev/x`: the fixed suffix after the last unknown value is already a registrable host
 * (two or more labels), so any subdomain of it is reported as `*.<suffix>`. A local suffix resolves as local.
 */
function externalSuffixHost(scheme: string, lastChunk: string): string | undefined {
  if (!lastChunk.startsWith('.')) return undefined;
  const host = parseHost(scheme, SUBDOMAIN_PLACEHOLDER + lastChunk);
  if (host === undefined) return undefined;
  if (isReservedLocalHost(host)) return host;
  const suffix = host.slice(SUBDOMAIN_PLACEHOLDER.length + 1);
  return suffix.includes('.') ? `*.${suffix}` : undefined;
}

function parseHost(scheme: string, hostPort: string): string | undefined {
  if (!hostPort) return undefined;
  try {
    return new URL(`${scheme}//${hostPort}/`).hostname;
  } catch {
    return undefined;
  }
}

/**
 * Host of an authority that continues into an unknown value with no literal `@` after it.
 * - With a `:`: the literal text before it is the host, unless it is a single label that may be a username
 *   (`api:${key}`) or a literal `@` later hands the host to an unknown value; then the host is unknown.
 * - Without a `:` (`https://third-party.dev${path}`): the literal text is the host when it is local or already
 *   dotted; a bare label that the unknown value may extend is an unknown host.
 * - With no literal host at all (`https://${host}`) nothing is known and nothing is reported.
 * Unknown hosts are reported conservatively as UNKNOWN_HOST.
 */
function hostBeforeUnknownAuthority(scheme: string, authority: string[]): string | undefined {
  const [first, ...rest] = authority;
  const hostSection = first.slice(first.lastIndexOf('@') + 1);
  const colon = hostSection.indexOf(':');
  const literalHost = colon === -1 ? hostSection : hostSection.slice(0, colon);
  if (!literalHost) return undefined;
  if (colon !== -1 && rest.some((chunk) => chunk.includes('@'))) return UNKNOWN_HOST;
  const host = parseHost(scheme, literalHost);
  if (host === undefined) return undefined;
  if (isReservedLocalHost(host)) return host;
  if (colon === -1) return host.includes('.') ? host : UNKNOWN_HOST;
  const mayBeUsername = !first.includes('@') && SINGLE_LABEL_HOST_PATTERN.test(host);
  return mayBeUsername ? UNKNOWN_HOST : host;
}

/** Host named by a `node:http(s)` `hostname` / `host` option; only a fully known value is checked. */
function optionHost(value: StaticText): string | undefined {
  if (value.parts.length !== 1 || !value.parts[0]) return undefined;
  return parseHost('http:', value.parts[0]) ?? '';
}

/** Loopback, docker gateway, and reserved names; excludes bare single labels, which may also be usernames. */
function isReservedLocalHost(host: string): boolean {
  const name = host.toLowerCase();
  return (
    LOCAL_HOST_NAMES.has(name) ||
    LOOPBACK_IPV4_PATTERN.test(name) ||
    RESERVED_LOCAL_SUFFIX_PATTERN.test(name) ||
    DOCUMENTATION_DOMAIN_PATTERN.test(name)
  );
}

function isLocalHost(host: string): boolean {
  return isReservedLocalHost(host) || SINGLE_LABEL_HOST_PATTERN.test(host);
}

/** Object literal an expression evaluates to, following in-scope `const` bindings. */
function objectLiteralOf(node: ts.Expression, resolver: ConstantResolver): ts.ObjectLiteralExpression | undefined {
  const expr = unwrapExpression(node);
  if (ts.isObjectLiteralExpression(expr)) return expr;
  if (!ts.isIdentifier(expr)) return undefined;
  const initializer = constInitializer(expr, resolver);
  return initializer ? objectLiteralOf(initializer, deeper(resolver)) : undefined;
}

/** Values of the named properties of an object literal (`{ url: X }` or shorthand `{ url }`). */
function propertyValues(object: ts.ObjectLiteralExpression, names: readonly string[]): ts.Expression[] {
  const values: ts.Expression[] = [];
  for (const property of object.properties) {
    if (ts.isShorthandPropertyAssignment(property) && names.includes(property.name.text)) {
      values.push(property.name);
    } else if (
      ts.isPropertyAssignment(property) &&
      (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) &&
      names.includes(property.name.text)
    ) {
      values.push(property.initializer);
    }
  }
  return values;
}

function isRequestCall(callee: ts.Expression): boolean {
  if (!ts.isPropertyAccessExpression(callee) || !REQUEST_METHODS.has(callee.name.text)) return false;
  const receiver = callee.expression;
  if (ts.isIdentifier(receiver)) return REQUEST_RECEIVERS.has(receiver.text);
  return ts.isPropertyAccessExpression(receiver) && REQUEST_RECEIVERS.has(receiver.name.text);
}

/** Name of the object a method is called on: `axios` in `axios.get`, `request` in `page.request.get`. */
function receiverName(callee: ts.PropertyAccessExpression): string | undefined {
  const receiver = callee.expression;
  if (ts.isIdentifier(receiver)) return receiver.text;
  return ts.isPropertyAccessExpression(receiver) ? receiver.name.text : undefined;
}

function optionValues(node: ts.Expression | undefined, names: readonly string[], resolver: ConstantResolver): ts.Expression[] {
  const options = node ? objectLiteralOf(node, resolver) : undefined;
  return options ? propertyValues(options, names) : [];
}

/** URL positions of a method call `receiver.method(...)`. */
/** An expression in a URL position, or in a host position (`node:http(s)` options) when `hostOnly` is set. */
interface UrlTarget {
  expression: ts.Expression;
  hostOnly: boolean;
}

function asUrlTargets(expressions: ts.Expression[]): UrlTarget[] {
  return expressions.map((expression) => ({ expression, hostOnly: false }));
}

/** `node:http(s)` `get` / `request`: a URL first argument, or the host of an options object. */
function nodeHttpTargets(first: ts.Expression, resolver: ConstantResolver): UrlTarget[] {
  const options = objectLiteralOf(first, resolver);
  if (!options) return asUrlTargets([first]);
  return propertyValues(options, NODE_HTTP_HOST_PROPERTIES).map((expression) => ({ expression, hostOnly: true }));
}

/** Whether an identifier is `get` / `request` imported by name from `node:http(s)`. */
function isNodeHttpImport(identifier: ts.Identifier, resolver: ConstantResolver): boolean {
  const declaration = resolver.checker?.getSymbolAtLocation(identifier)?.declarations?.[0];
  if (!declaration || !ts.isImportSpecifier(declaration)) return false;
  const imported = (declaration.propertyName ?? declaration.name).text;
  const moduleSpecifier = stringLiteralText(declaration.parent.parent.parent.moduleSpecifier);
  return NODE_HTTP_METHODS.has(imported) && moduleSpecifier !== undefined && NODE_HTTP_MODULES.has(moduleSpecifier);
}

function methodUrlExpressions(node: ts.CallExpression, callee: ts.PropertyAccessExpression, resolver: ConstantResolver): UrlTarget[] {
  const method = callee.name.text;
  const receiver = receiverName(callee);
  const [first] = node.arguments;
  if (BASE_URL_OPTION_CALLEES.has(method)) return asUrlTargets(optionValues(first, BASE_URL_PROPERTIES, resolver));
  if (method === TEST_OPTION_METHOD) {
    const isTestOptions = receiver !== undefined && TEST_OPTION_RECEIVERS.has(receiver);
    return isTestOptions ? asUrlTargets(optionValues(first, BASE_URL_PROPERTIES, resolver)) : [];
  }
  if (receiver === AXIOS_RECEIVER && method === AXIOS_CREATE_METHOD) {
    return asUrlTargets(optionValues(first, BASE_URL_PROPERTIES, resolver));
  }
  if (receiver && NODE_HTTP_RECEIVERS.has(receiver) && NODE_HTTP_METHODS.has(method)) return nodeHttpTargets(first, resolver);
  if (isRequestCall(callee)) {
    const config = objectLiteralOf(first, resolver);
    if (config) return asUrlTargets(propertyValues(config, REQUEST_CONFIG_URL_PROPERTIES));
    const configIndex = receiver === AXIOS_RECEIVER ? AXIOS_CONFIG_ARGUMENT_INDEX.get(method) : undefined;
    const baseUrls = configIndex === undefined ? [] : optionValues(node.arguments[configIndex], BASE_URL_PROPERTIES, resolver);
    return asUrlTargets([first, ...baseUrls]);
  }
  return URL_ARGUMENT_CALLEES.has(method) ? asUrlTargets([first]) : [];
}

/** The arguments of a call or constructor that sit in a URL or host position for that API; bodies and headers are excluded. */
function urlPositionExpressions(node: ts.CallExpression | ts.NewExpression, resolver: ConstantResolver): UrlTarget[] {
  const callee = node.expression;
  const first = node.arguments?.[0];
  if (!first) return [];
  if (ts.isNewExpression(node)) {
    return ts.isIdentifier(callee) && URL_ARGUMENT_CONSTRUCTORS.has(callee.text) ? asUrlTargets([first]) : [];
  }
  if (ts.isPropertyAccessExpression(callee)) return methodUrlExpressions(node, callee, resolver);
  if (!ts.isIdentifier(callee)) return [];
  if (isNodeHttpImport(callee, resolver)) return nodeHttpTargets(first, resolver);
  if (REQUEST_RECEIVERS.has(callee.text)) {
    const config = objectLiteralOf(first, resolver);
    return asUrlTargets(config ? propertyValues(config, REQUEST_CONFIG_URL_PROPERTIES) : [first]);
  }
  if (BASE_URL_OPTION_CALLEES.has(callee.text)) return asUrlTargets(optionValues(first, BASE_URL_PROPERTIES, resolver));
  return URL_ARGUMENT_CALLEES.has(callee.text) ? asUrlTargets([first]) : [];
}

/** One program over the automation files so identifiers resolve through real scopes; no lib or module resolution. */
function createAutomationChecker(files: string[]): { program: ts.Program; checker: ts.TypeChecker } | undefined {
  if (files.length === 0) return undefined;
  const compilerOptions: ts.CompilerOptions = {
    allowJs: true,
    noLib: true,
    noResolve: true,
    noEmit: true,
    types: [],
    target: ts.ScriptTarget.Latest,
    jsx: ts.JsxEmit.Preserve,
    // Each file is its own module so same-named top-level constants in different files never merge.
    moduleDetection: ts.ModuleDetectionKind.Force,
  };
  const host = ts.createCompilerHost(compilerOptions);
  const originalReadFile = host.readFile.bind(host);
  host.readFile = (fileName: string): string | undefined => {
    const cached = activeScanCache?.files.get(fileName);
    if (cached !== undefined) return cached;
    return originalReadFile(fileName);
  };
  host.getSourceFile = (fileName: string, languageVersionOrOptions: ts.ScriptTarget | ts.CreateSourceFileOptions): ts.SourceFile | undefined => {
    const text = host.readFile(fileName);
    if (text === undefined) return undefined;
    return ts.createSourceFile(fileName, text, languageVersionOrOptions, true);
  };
  const program = ts.createProgram(files, compilerOptions, host);
  return { program, checker: program.getTypeChecker() };
}

function checkGovernance(targetDir?: string): Violation[] {
  const violations: Violation[] = [];
  const scanDirs = targetDir ? [targetDir] : [SRC_DIR, TESTS_DIR, path.join(ROOT_DIR, 'scripts')];
  const files = scanDirs
    .flatMap((dir) => scanDirectory(dir, SUPPORTED_EXTENSIONS))
    .filter((f) => !f.endsWith('guard-anti-cheat.ts') && !f.endsWith('guard-anti-cheat-rules.test.ts'));
  const isAutomationFile = (file: string) => {
    const rel = path.relative(ROOT_DIR, file).split(path.sep);
    return rel[0] === 'scripts' || rel[0] === 'tests' || Boolean(targetDir);
  };

  const cachedByFile = new Map<string, Violation[]>();
  const uncachedAutomationFiles: string[] = [];
  for (const file of files) {
    const cached = getCachedGateViolations(file, 'g56');
    if (cached !== undefined) {
      cachedByFile.set(file, cached);
    } else if (isAutomationFile(file)) {
      uncachedAutomationFiles.push(file);
    }
  }

  const automationProgram = createAutomationChecker(uncachedAutomationFiles);

  for (const file of files) {
    const cached = cachedByFile.get(file);
    if (cached !== undefined) {
      violations.push(...cached);
      continue;
    }
    const fileViolations: Violation[] = [];
    const relFile = path.relative(ROOT_DIR, file);
    const automation = isAutomationFile(file);
    const programFile = automation ? automationProgram?.program.getSourceFile(file) : undefined;
    const sourceFile = programFile ?? parseCachedSourceFile(file);
    const resolver: ConstantResolver = { checker: programFile ? automationProgram?.checker : undefined, depth: 0 };

    const visit = (node: ts.Node) => {
      // G6: built-in modules must be imported with the node: prefix.
      let specifier: string | undefined;
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        specifier = stringLiteralText(node.moduleSpecifier);
      } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
        specifier = stringLiteralText(node.moduleReference.expression);
      } else if (
        ts.isCallExpression(node) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
      ) {
        specifier = stringLiteralText(node.arguments[0]);
      }
      if (specifier && NODE_BUILTINS.has(specifier)) {
        const { line, snippet } = getNodeSnippet(sourceFile, node);
        fileViolations.push({
          file: relFile,
          line,
          rule: 'G6-NODE-PREFIX',
          snippet,
          message: `Built-in module "${specifier}" must be imported as "node:${specifier}".`,
          symbol: specifier,
        });
      }

      // G5: automation must not navigate to or fetch a non-local site (e.g. scraping a third-party service).
      if (automation && (ts.isCallExpression(node) || ts.isNewExpression(node))) {
        for (const target of urlPositionExpressions(node, resolver)) {
          const value = staticText(target.expression, resolver);
          const host = target.hostOnly ? optionHost(value) : externalUrlHost(value);
          if (host === undefined || isLocalHost(host)) continue;
          const { line, snippet } = getNodeSnippet(sourceFile, node);
          fileViolations.push({
            file: relFile,
            line,
            rule: 'G5-EXTERNAL-NAVIGATION',
            snippet,
            message: `Script or test reaches the external host "${host}". Automation may only target the local app.`,
            symbol: host,
          });
          break;
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    setCachedGateViolations(file, 'g56', fileViolations);
    violations.push(...fileViolations);
  }
  return violations;
}

// ============================================================================
// Gate 8: Secret-like literals that trigger external secret scanners
// ============================================================================
interface SecretLiteralRule {
  id: string;
  regex: RegExp;
  allow?: (match: string) => boolean;
  advice: string;
}

const SECRET_SCAN_DIR_NAMES: readonly string[] = [
  'src',
  'tests',
  'scripts',
  'sdk',
  'e2e',
  'bench',
  'docs',
  'docs-site',
  'deploy',
];

const AWS_EXAMPLE_MARKER = /(?:EXAMPLE|TEST|STUB|IGNORED|FALLBACK|DUMMY|FAKE|SAMPLE)/;

const SECRET_LITERAL_PRECHECK =
  /whsec_|(?:sk|rk|pk)_(?:live|test)_|(?:gh[pousr]|github_pat)_|(?:AKIA|ASIA)|AIza|xox[baprs]-|hooks\.slack\.com\/services\/|SG\.|npm_|pypi-|sk-(?:ant|proj)-|BEGIN [A-Z ]*PRIVATE KEY/;

const SECRET_LITERAL_RULES: readonly SecretLiteralRule[] = [
  {
    id: 'webhook-signing-secret',
    regex: /\bwhsec_(?:[0-9A-Za-z]{24,}|[0-9A-Za-z_-]{32,})\b/g,
    advice: 'Generate webhook test secrets dynamically (generateWebhookSecret()) or use a short placeholder such as "whsec_test".',
  },
  {
    id: 'payment-api-key',
    regex: /\b(?:sk|rk|pk)_(?:live|test)_[0-9A-Za-z]{24,}\b/g,
    advice: 'Use a non-secret placeholder or dynamic test helper instead of a provider API key literal.',
  },
  {
    id: 'github-token',
    regex: /\b(?:(?:ghp|gho|ghu|ghs|ghr)_[0-9A-Za-z]{36}|github_pat_[0-9A-Za-z]{22}_[0-9A-Za-z]{59})\b/g,
    advice: 'Never commit GitHub token literals; construct synthetic test tokens dynamically.',
  },
  {
    id: 'aws-access-key-id',
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    allow: (match) => AWS_EXAMPLE_MARKER.test(match),
    advice: 'Use an explicit AWS example/stub key ID (such as AKIAIOSFODNN7EXAMPLE) for tests.',
  },
  {
    id: 'google-api-key',
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/g,
    advice: 'Never commit Google API key literals; use a short stub string in tests.',
  },
  {
    id: 'slack-token',
    regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
    advice: 'Never commit Slack token literals; construct synthetic test values dynamically.',
  },
  {
    id: 'slack-webhook',
    regex: /https:\/\/hooks\.slack\.com\/services\/T[0-9A-Z]+\/B[0-9A-Z]+\/[0-9A-Za-z]+/g,
    advice: 'Never commit Slack webhook URLs; use an example.test URL in tests.',
  },
  {
    id: 'sendgrid-api-key',
    regex: /\bSG\.[0-9A-Za-z_-]{22}\.[0-9A-Za-z_-]{43}\b/g,
    advice: 'Never commit SendGrid API key literals.',
  },
  {
    id: 'npm-token',
    regex: /\bnpm_[0-9A-Za-z]{36}\b/g,
    advice: 'Never commit npm token literals.',
  },
  {
    id: 'pypi-token',
    regex: /\bpypi-[0-9A-Za-z_-]{40,}\b/g,
    advice: 'Never commit PyPI token literals.',
  },
  {
    id: 'ai-provider-key',
    regex: /\b(?:sk-ant-[0-9A-Za-z_-]{20,}|sk-proj-[0-9A-Za-z_-]{20,})\b/g,
    advice: 'Never commit API key literals; load credentials from environment variables.',
  },
  {
    id: 'private-key-pem',
    regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----(?:\\n|\r?\n)[A-Za-z0-9+/=\s\\n]{64,}-----END [A-Z ]*PRIVATE KEY-----/g,
    advice: 'Generate private keys dynamically in tests (node:crypto) or use minimal non-key stubs.',
  },
];

function redactSecretValue(value: string): string {
  const prefix = value.slice(0, Math.min(8, value.length));
  return `${prefix}***[len=${value.length}]`;
}

function checkSecretLiterals(targetDir?: string): Violation[] {
  const violations: Violation[] = [];
  const scanDirs = targetDir ? [targetDir] : SECRET_SCAN_DIR_NAMES.map((dir) => path.join(ROOT_DIR, dir));
  const files = scanDirs
    .flatMap((dir) => scanDirectory(dir, SECRET_SCAN_EXTENSIONS))
    .filter((f) => !f.endsWith('guard-anti-cheat.ts') && !f.endsWith('guard-anti-cheat-rules.test.ts'));

  for (const file of files) {
    const cached = getCachedGateViolations(file, 'g8');
    if (cached !== undefined) {
      violations.push(...cached);
      continue;
    }
    const fileViolations: Violation[] = [];
    const content = readCachedFile(file);
    if (SECRET_LITERAL_PRECHECK.test(content)) {
      const relFile = path.relative(ROOT_DIR, file);
      for (const rule of SECRET_LITERAL_RULES) {
        rule.regex.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = rule.regex.exec(content)) !== null) {
          if (rule.allow?.(match[0])) continue;
          const { line, snippet } = getLineAndSnippet(content, match.index, match[0].length);
          const safeSnippet = snippet.split(match[0]).join(redactSecretValue(match[0]));
          fileViolations.push({
            file: relFile,
            line,
            rule: 'G8-SECRET-LITERAL',
            symbol: rule.id,
            snippet: safeSnippet,
            message: `Hardcoded secret-like literal matching "${rule.id}" (${redactSecretValue(match[0])}). ${rule.advice}`,
          });
        }
      }
    }
    setCachedGateViolations(file, 'g8', fileViolations);
    violations.push(...fileViolations);
  }
  return violations;
}

// ============================================================================
// Main Execution & Ratchet Baseline Engine
// ============================================================================
export function runAntiCheatGuard(options: {
  targetDir?: string;
  baselinePath?: string;
  updateBaseline?: boolean;
  strict?: boolean;
  cachePath?: string;
  useCache?: boolean;
} = {}): { violations: Violation[]; success: boolean } {
  const previousCache = activeScanCache;
  const currentCache = createScanCache(options);
  activeScanCache = currentCache;
  let allViolations: Violation[];
  try {
    allViolations = [
      ...checkCircularMocking(options.targetDir),
      ...checkSilentPassBypasses(options.targetDir),
      ...checkSkipsFailUnderStrictMode(options.targetDir),
      ...checkProductionCheats(options.targetDir),
      ...checkHollowAssertions(options.targetDir),
      ...checkGovernance(options.targetDir),
      ...checkAbsoluteTimeBounds(options.targetDir),
      ...checkSecretLiterals(options.targetDir),
    ];
    saveDiskCache(currentCache);
  } finally {
    activeScanCache = previousCache;
  }

  const errors = allViolations.filter((v) => v.severity !== 'warning');
  const warnings = allViolations.filter((v) => v.severity === 'warning');

  if (warnings.length > 0) {
    console.warn(`\x1b[33m⚠️  [WARNING] Found ${warnings.length} non-blocking integrity notice(s):\x1b[0m`);
    for (const w of warnings) {
      console.warn(`  \x1b[33m${w.file}:${w.line}\x1b[0m [${w.rule}] (${w.symbol || 'n/a'}): ${w.message}`);
    }
    console.warn('');
  }

  const baselineFile = options.baselinePath || path.join(ROOT_DIR, 'scripts', 'anti-cheat-baseline.json');

  if (options.updateBaseline) {
    const defaultWpForFile = (v: Violation): string => {
      if (v.file.includes('cad') || (v.symbol && /step|iges|emf|wmf|cgm/i.test(v.symbol))) return 'WP-46';
      if (v.file.includes('font')) return 'WP-42';
      if (v.file.includes('archive')) return 'WP-45';
      if (v.file.includes('office') || v.file.includes('xlsx') || v.file.includes('ods')) return 'WP-43';
      if (v.file.includes('media') || v.file.includes('audio') || v.file.includes('video')) return 'WP-44';
      if (v.file.includes('raw') || v.file.includes('dng')) return 'WP-47';
      if (v.file.includes('ocr')) return 'WP-48';
      if (v.file.includes('pdf')) return 'WP-41';
      return 'WP-03';
    };

    const newBaseline: BaselineEntry[] = errors.map((e) => ({
      rule: e.rule,
      file: e.file,
      symbol: e.symbol,
      reason: e.message,
      owningWP: defaultWpForFile(e),
    }));

    fs.writeFileSync(baselineFile, JSON.stringify(newBaseline, null, 2) + '\n', 'utf-8');
    console.log(`\x1b[32m✅ Successfully updated ratchet baseline with ${newBaseline.length} entries at ${baselineFile}\x1b[0m\n`);
    return { violations: allViolations, success: true };
  }

  if (options.strict || !fs.existsSync(baselineFile)) {
    if (errors.length > 0) {
      console.error(`\x1b[31m❌ [REJECTED] Found ${errors.length} Anti-Cheating violation(s) (strict / no baseline):\x1b[0m\n`);
      for (const e of errors) {
        console.error(`  \x1b[33m${e.file}:${e.line}\x1b[0m [\x1b[31m${e.rule}\x1b[0m] (${e.symbol || 'n/a'})`);
        console.error(`    Snippet : "${e.snippet}"`);
        console.error(`    Reason  : ${e.message}\n`);
      }
      return { violations: allViolations, success: false };
    }
    console.log('\x1b[32m✅ [PASS] Zero shortcuts, zero circular mocks, zero silent passes, zero hollow assertions detected.\x1b[0m\n');
    return { violations: allViolations, success: true };
  }

  // Ratchet Baseline Verification
  const baseline: BaselineEntry[] = JSON.parse(fs.readFileSync(baselineFile, 'utf-8'));
  const matchedBaselineIndices = new Set<number>();
  const unbaselinedErrors: Violation[] = [];

  for (const err of errors) {
    let matched = false;
    for (let i = 0; i < baseline.length; i++) {
      if (matchedBaselineIndices.has(i)) continue;
      const b = baseline[i];
      if (b.rule === err.rule && b.file === err.file) {
        if (!b.symbol || b.symbol === err.symbol) {
          matchedBaselineIndices.add(i);
          matched = true;
          break;
        }
      }
    }
    if (!matched) {
      unbaselinedErrors.push(err);
    }
  }

  const staleBaselineEntries = baseline.filter((_, idx) => !matchedBaselineIndices.has(idx));

  if (unbaselinedErrors.length > 0) {
    console.error(`\x1b[31m❌ [REJECTED] Found ${unbaselinedErrors.length} NEW Anti-Cheating violation(s) NOT covered by ratchet baseline:\x1b[0m\n`);
    for (const e of unbaselinedErrors) {
      console.error(`  \x1b[33m${e.file}:${e.line}\x1b[0m [\x1b[31m${e.rule}\x1b[0m] (${e.symbol || 'n/a'})`);
      console.error(`    Snippet : "${e.snippet}"`);
      console.error(`    Reason  : ${e.message}\n`);
    }
    return { violations: allViolations, success: false };
  }

  if (staleBaselineEntries.length > 0) {
    console.error(`\x1b[31m❌ [RATCHET VIOLATION] Found ${staleBaselineEntries.length} baseline entry/entries that are no longer violated!\x1b[0m`);
    console.error('The baseline MUST ratchet down. Please remove resolved violations from scripts/anti-cheat-baseline.json:\n');
    for (const s of staleBaselineEntries) {
      console.error(`  - [${s.rule}] ${s.file} (${s.symbol || 'n/a'}) [owning: ${s.owningWP}]`);
    }
    console.error('');
    return { violations: allViolations, success: false };
  }

  const wpCounts = baseline.reduce((acc, b) => {
    acc[b.owningWP] = (acc[b.owningWP] || 0) + 1;
    return acc;
  }, {} as Record<string, number>);

  const wpSummary = Object.entries(wpCounts)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([wp, count]) => `${wp}: ${count}`)
    .join(', ');

  console.log(`\x1b[32m✅ [PASS] Zero un-baselined violations detected.\x1b[0m`);
  console.log(`🔒 Active ratchet baseline: ${baseline.length} locked violations (${wpSummary})\n`);
  return { violations: allViolations, success: true };
}

// CLI entry point
if (require.main === module || process.argv[1]?.endsWith('guard-anti-cheat.ts')) {
  console.log('\n🔒 Running EasyConvert Anti-Cheating & Integrity Guard...\n');

  const args = process.argv.slice(2);
  const updateBaseline = args.includes('--update-baseline');
  const strict = args.includes('--strict');
  let targetDir: string | undefined;
  let baselinePath: string | undefined;

  const targetIdx = args.findIndex((a) => a === '--target' || a === '-t');
  if (targetIdx !== -1 && args[targetIdx + 1]) {
    targetDir = path.resolve(args[targetIdx + 1]);
  }

  const baseIdx = args.indexOf('--baseline');
  if (baseIdx !== -1 && args[baseIdx + 1]) {
    baselinePath = path.resolve(args[baseIdx + 1]);
  }

  const { success } = runAntiCheatGuard({
    targetDir,
    baselinePath,
    updateBaseline,
    strict,
  });

  if (!success) {
    process.exit(1);
  }
}
