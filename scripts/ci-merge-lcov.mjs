#!/usr/bin/env node
/**
 * Merges sharded Vitest LCOV reports (`lcov.info`) into one repository-relative
 * LCOV report and JSON/Markdown coverage summary.
 *
 *   node scripts/ci-merge-lcov.mjs \
 *     --input-dir <dir> --expected <n> --out <lcov.info> \
 *     [--summary-json <summary.json>] [--summary-md <summary.md>] \
 *     [--min-files <n>] [--root <dir>] [--no-verify-paths] [file.info ...]
 *
 * Reference semantics:
 *   - SonarSource/SonarJS LCOVParser.java (SF/DA/BRDA line and branch parsing,
 *     1-based line validation, repository-relative SF paths).
 *   - istanbul-reports/lib/lcovonly/index.js (FN/FNDA/FNF/FNH/DA/LF/LH/BRDA/BRF/BRH output).
 *
 * Exit codes: 0 ok, 1 validation/policy failure, 2 malformed input or CLI usage.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DEFAULT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const EXIT_OK = 0;
export const EXIT_POLICY_FAILURE = 1;
export const EXIT_MALFORMED_INPUT = 2;

export const MAX_INPUT_FILES = 128;
export const MAX_INPUT_BYTES_PER_FILE = 32 * 1024 * 1024;
export const MAX_TOTAL_INPUT_BYTES = 256 * 1024 * 1024;
export const MAX_SOURCE_FILES = 20_000;
export const MAX_LINES_PER_FILE = 200_000;
export const MAX_BRANCHES_PER_FILE = 500_000;
export const MAX_FUNCTIONS_PER_FILE = 100_000;
export const MAX_WALK_DEPTH = 4;
export const MAX_WALK_ENTRIES = 10_000;
export const MAX_PATH_LENGTH = 1024;

const POSITIVE_INT_PATTERN = /^[1-9]\d*$/;
const NON_NEGATIVE_INT_PATTERN = /^\d+$/;
/**
 * A branch count below zero: V8 block coverage subtracts a nested block's count from its parent's, and the subtraction can go
 * below zero when the counts were sampled at different times (seen as `BRDA:...,-3` in a conformance shard). The branch was
 * not observed as taken, so it is merged as 0 (not taken). Line and function counts stay strict.
 */
const NEGATIVE_INT_PATTERN = /^-\d+$/;
/** The path cache's value for a source outside `src/`, whose record is dropped. */
const OUTSIDE_SRC = '\0outside-src';
const BRANCH_TOKEN_PATTERN = /^[0-9A-Za-z_.-]{1,64}$/;
const DA_CHECKSUM_PATTERN = /^[0-9A-Za-z+/=_-]{1,128}$/;
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
const SUMMARY_PREFIXES = new Set(['FNF', 'FNH', 'LF', 'LH', 'BRF', 'BRH']);

export class LcovMergeError extends Error {
  constructor(message, exitCode = EXIT_MALFORMED_INPUT) {
    super(message);
    this.name = 'LcovMergeError';
    this.exitCode = exitCode;
  }
}

/**
 * A source of the repository outside `src/` (the SDK under `sdk/`, which tests import): its record is read and dropped, since the
 * report covers the product's `src/`. Paths outside the repository and unsafe segments still fail.
 */
export class OutsideSrcPathError extends LcovMergeError {
  constructor(message) {
    super(message);
    this.name = 'OutsideSrcPathError';
  }
}

function compareCodeUnits(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function compareToken(a, b) {
  const aNum = NON_NEGATIVE_INT_PATTERN.test(a);
  const bNum = NON_NEGATIVE_INT_PATTERN.test(b);
  if (aNum && bNum) {
    const diff = Number(a) - Number(b);
    if (diff !== 0) return diff;
  }
  return compareCodeUnits(a, b);
}

function addSaturating(a, b) {
  const sum = a + b;
  return sum > Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : sum;
}

function parseStrictPositiveInt(raw, label) {
  if (!POSITIVE_INT_PATTERN.test(raw)) {
    throw new LcovMergeError(`${label} must be a positive integer, got "${raw}"`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new LcovMergeError(`${label} exceeds safe integer range: "${raw}"`);
  }
  return value;
}

function parseStrictNonNegativeInt(raw, label) {
  if (!NON_NEGATIVE_INT_PATTERN.test(raw)) {
    throw new LcovMergeError(`${label} must be a non-negative integer, got "${raw}"`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new LcovMergeError(`${label} exceeds safe integer range: "${raw}"`);
  }
  return value;
}

const PACKAGE_DIR_SEGMENT = /^[A-Za-z0-9._-]+$/;

/** Splits an allowed source path (`src/...` or `packages/<dir>/src/...`) into its root prefix and file segments, else null. */
function sourceRootOf(relPosix) {
  const segments = relPosix.split('/');
  if (segments[0] === 'src' && segments.length >= 2) {
    return { baseSegments: ['src'], fileSegments: segments.slice(1) };
  }
  if (
    segments[0] === 'packages' &&
    segments.length >= 4 &&
    PACKAGE_DIR_SEGMENT.test(segments[1]) &&
    segments[2] === 'src'
  ) {
    return { baseSegments: ['packages', segments[1], 'src'], fileSegments: segments.slice(3) };
  }
  return null;
}

function validateRelativeSrcPath(relPosix, rawLabel) {
  if (relPosix.length === 0 || relPosix.length > MAX_PATH_LENGTH) {
    throw new LcovMergeError(`invalid SF path length: "${rawLabel}"`);
  }
  if (CONTROL_CHAR_PATTERN.test(relPosix)) {
    throw new LcovMergeError(`SF path contains control characters: "${rawLabel}"`);
  }
  const segments = relPosix.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new LcovMergeError(`SF path contains unsafe segment "${segment}": "${rawLabel}"`);
    }
  }
  if (sourceRootOf(relPosix) === null) {
    throw new OutsideSrcPathError(`SF path must be under src/ or packages/<package>/src/: "${rawLabel}"`);
  }
  return relPosix;
}

function isPosixAbsolute(posixPath) {
  return posixPath.startsWith('/') || /^[A-Za-z]:\//.test(posixPath);
}

function isRegularFileInsideSrc(root, srcRealPath, relPosix) {
  const rootInfo = sourceRootOf(relPosix);
  if (rootInfo === null) return false;
  const candidate = path.resolve(root, relPosix);
  let stat;
  try {
    stat = fs.lstatSync(candidate);
  } catch {
    return false;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) return false;
  let realCandidate;
  let realBase;
  try {
    realCandidate = fs.realpathSync(candidate);
    realBase =
      rootInfo.baseSegments.length === 1 && rootInfo.baseSegments[0] === 'src' && srcRealPath !== null
        ? srcRealPath
        : fs.realpathSync(path.join(root, ...rootInfo.baseSegments));
  } catch {
    return false;
  }
  const expectedReal = path.join(realBase, ...rootInfo.fileSegments);
  return realCandidate === expectedReal;
}

function resolveRealPosixPath(targetPath) {
  try {
    return fs.realpathSync(targetPath).replace(/\\/g, '/').replace(/\/+$/, '');
  } catch {
    return null;
  }
}

/**
 * Normalizes an LCOV `SF:` path into a canonical repository-relative POSIX path (`src/...`).
 * Rejects path traversal, control characters, paths outside `src/`, and (when `verifyPaths`
 * is true) missing files or symlinks along any path segment under `<root>/src`.
 *
 * @param {string} rawPath
 * @param {{ root?: string, verifyPaths?: boolean, srcRealPath?: string | null, rootRealPosix?: string | null }} [options]
 * @returns {string}
 */
export function normalizeSourcePath(
  rawPath,
  { root = ROOT_DEFAULT, verifyPaths = true, srcRealPath = null, rootRealPosix } = {}
) {
  if (typeof rawPath !== 'string' || rawPath.trim() === '') {
    throw new LcovMergeError('SF record has an empty source path');
  }
  if (rawPath.length > MAX_PATH_LENGTH * 2 || CONTROL_CHAR_PATTERN.test(rawPath)) {
    throw new LcovMergeError(`SF record has an invalid source path: "${rawPath.slice(0, 80)}"`);
  }

  const posix = rawPath.replace(/\\/g, '/');
  const rootPosix = path.resolve(root).replace(/\\/g, '/').replace(/\/+$/, '');
  const resolvedRootRealPosix = rootRealPosix === undefined ? resolveRealPosixPath(root) : rootRealPosix;
  const resolvedSrcReal =
    srcRealPath ?? (verifyPaths && fs.existsSync(path.join(root, 'src')) ? fs.realpathSync(path.join(root, 'src')) : null);

  let relPosix = null;
  if (posix.startsWith(`${rootPosix}/`)) {
    relPosix = posix.slice(rootPosix.length + 1);
  } else if (resolvedRootRealPosix !== null && posix.startsWith(`${resolvedRootRealPosix}/`)) {
    relPosix = posix.slice(resolvedRootRealPosix.length + 1);
  } else if (!isPosixAbsolute(posix)) {
    let stripped = posix;
    while (stripped.startsWith('./')) stripped = stripped.slice(2);
    relPosix = stripped;
  } else {
    const candidates = [];
    for (let idx = posix.indexOf('/packages/'); idx !== -1; idx = posix.indexOf('/packages/', idx + 1)) {
      candidates.push(posix.slice(idx + 1));
    }
    for (let idx = posix.indexOf('/src/'); idx !== -1; idx = posix.indexOf('/src/', idx + 1)) {
      candidates.push(posix.slice(idx + 1));
    }
    if (candidates.length === 0) {
      throw new LcovMergeError(`SF path does not resolve under src/ or packages/<package>/src/: "${rawPath}"`);
    }
    const acceptable = (candidate) => {
      try {
        validateRelativeSrcPath(candidate, rawPath);
        return true;
      } catch {
        return false;
      }
    };
    if (verifyPaths) {
      relPosix =
        candidates.find((candidate) => {
          return acceptable(candidate) && isRegularFileInsideSrc(root, resolvedSrcReal, candidate);
        }) ?? candidates.find(acceptable) ?? candidates[0];
    } else {
      relPosix = candidates.find(acceptable) ?? candidates[0];
    }
  }

  const normalized = validateRelativeSrcPath(relPosix, rawPath);
  if (verifyPaths) {
    if (!isRegularFileInsideSrc(root, resolvedSrcReal, normalized)) {
      throw new LcovMergeError(`SF path does not match a regular file under ${root}/src or ${root}/packages/<package>/src: "${normalized}"`, EXIT_POLICY_FAILURE);
    }
  }
  return normalized;
}

function createEmptyFileRecord(sourcePath) {
  return {
    path: sourcePath,
    lines: new Map(),
    branches: new Map(),
    functions: new Map(),
    orphanFunctions: new Map(),
  };
}

function parseDaRecord(fileRecord, suffix, where) {
  const parts = suffix.split(',');
  if (parts.length !== 2 && parts.length !== 3) {
    throw new LcovMergeError(`${where}: malformed DA record "${suffix}"`);
  }
  if (parts.length === 3 && !DA_CHECKSUM_PATTERN.test(parts[2])) {
    throw new LcovMergeError(`${where}: malformed DA checksum "${parts[2].slice(0, 40)}"`);
  }
  const line = parseStrictPositiveInt(parts[0], `${where} DA line`);
  const hits = parseStrictNonNegativeInt(parts[1], `${where} DA hits`);
  const prev = fileRecord.lines.get(line);
  if (prev === undefined) {
    if (fileRecord.lines.size >= MAX_LINES_PER_FILE) {
      throw new LcovMergeError(`${where}: ${fileRecord.path} exceeds ${MAX_LINES_PER_FILE} DA records`);
    }
    fileRecord.lines.set(line, hits);
  } else {
    fileRecord.lines.set(line, addSaturating(prev, hits));
  }
}

function parseBrdaRecord(fileRecord, suffix, where) {
  const parts = suffix.split(',');
  if (parts.length !== 4) {
    throw new LcovMergeError(`${where}: malformed BRDA record "${suffix}"`);
  }
  const line = parseStrictPositiveInt(parts[0], `${where} BRDA line`);
  const block = parts[1];
  const branch = parts[2];
  const takenRaw = parts[3];
  if (!BRANCH_TOKEN_PATTERN.test(block) || !BRANCH_TOKEN_PATTERN.test(branch)) {
    throw new LcovMergeError(`${where}: invalid BRDA block/branch "${suffix}"`);
  }
  const taken = takenRaw === '-' ? null : NEGATIVE_INT_PATTERN.test(takenRaw) && takenRaw.length <= 20 ? 0 : parseStrictNonNegativeInt(takenRaw, `${where} BRDA taken`);
  const key = `${line}\0${block}\0${branch}`;
  const existing = fileRecord.branches.get(key);
  if (existing === undefined) {
    if (fileRecord.branches.size >= MAX_BRANCHES_PER_FILE) {
      throw new LcovMergeError(`${where}: ${fileRecord.path} exceeds ${MAX_BRANCHES_PER_FILE} BRDA records`);
    }
    fileRecord.branches.set(key, { line, block, branch, taken });
  } else if (taken !== null) {
    existing.taken = existing.taken === null ? taken : addSaturating(existing.taken, taken);
  }
}

function parseFnRecord(blockFns, filePath, suffix, where) {
  const commaIdx = suffix.indexOf(',');
  if (commaIdx <= 0 || commaIdx === suffix.length - 1) {
    throw new LcovMergeError(`${where}: malformed FN record "${suffix}"`);
  }
  const line = parseStrictPositiveInt(suffix.slice(0, commaIdx), `${where} FN line`);
  const name = suffix.slice(commaIdx + 1);
  if (CONTROL_CHAR_PATTERN.test(name)) {
    throw new LcovMergeError(`${where}: FN name contains control characters`);
  }
  if (blockFns.length >= MAX_FUNCTIONS_PER_FILE) {
    throw new LcovMergeError(`${where}: ${filePath} exceeds ${MAX_FUNCTIONS_PER_FILE} FN records`);
  }
  blockFns.push({ line, name });
}

function parseFndaRecord(blockFndas, filePath, suffix, where) {
  const commaIdx = suffix.indexOf(',');
  if (commaIdx <= 0 || commaIdx === suffix.length - 1) {
    throw new LcovMergeError(`${where}: malformed FNDA record "${suffix}"`);
  }
  const hits = parseStrictNonNegativeInt(suffix.slice(0, commaIdx), `${where} FNDA hits`);
  const name = suffix.slice(commaIdx + 1);
  if (CONTROL_CHAR_PATTERN.test(name)) {
    throw new LcovMergeError(`${where}: FNDA name contains control characters`);
  }
  if (blockFndas.length >= MAX_FUNCTIONS_PER_FILE) {
    throw new LcovMergeError(`${where}: ${filePath} exceeds ${MAX_FUNCTIONS_PER_FILE} FNDA records`);
  }
  blockFndas.push({ hits, name });
}

function countOrphanFunctions(orphanMap) {
  let total = 0;
  for (const slots of orphanMap.values()) total += slots.length;
  return total;
}

function registerBlockFnDeclarations(fileRecord, blockFns, where) {
  const intraLineCounts = new Map();
  const blockEntriesByName = new Map();

  for (const { line, name } of blockFns) {
    const intraKey = `${line}\0${name}`;
    const intraOcc = intraLineCounts.get(intraKey) ?? 0;
    intraLineCounts.set(intraKey, intraOcc + 1);

    const key = `${line}\0${name}\0${intraOcc}`;
    let entry = fileRecord.functions.get(key);
    if (entry === undefined) {
      if (fileRecord.functions.size >= MAX_FUNCTIONS_PER_FILE) {
        throw new LcovMergeError(`${where}: ${fileRecord.path} exceeds ${MAX_FUNCTIONS_PER_FILE} FN records`);
      }
      const orphans = fileRecord.orphanFunctions.get(name);
      const adoptedHits = orphans && orphans.length > 0 ? orphans.shift() : 0;
      if (orphans && orphans.length === 0) {
        fileRecord.orphanFunctions.delete(name);
      }
      entry = { line, name, intraOcc, hits: adoptedHits };
      fileRecord.functions.set(key, entry);
    }

    let nameEntries = blockEntriesByName.get(name);
    if (nameEntries === undefined) {
      nameEntries = [];
      blockEntriesByName.set(name, nameEntries);
    }
    nameEntries.push(entry);
  }
  return blockEntriesByName;
}

function buildDeclaredByNameIndex(functionsMap) {
  const index = new Map();
  const sorted = [...functionsMap.values()].sort(
    (a, b) => a.line - b.line || compareCodeUnits(a.name, b.name) || a.intraOcc - b.intraOcc
  );
  for (const fn of sorted) {
    let list = index.get(fn.name);
    if (list === undefined) {
      list = [];
      index.set(fn.name, list);
    }
    list.push(fn);
  }
  return index;
}

function applyUnmatchedFnda(fileRecord, name, hits, orphanIdx, blockEntries, declaredByName, where) {
  const matchedSet = blockEntries ? new Set(blockEntries) : null;
  const known = (declaredByName.get(name) ?? []).filter((fn) => matchedSet === null || !matchedSet.has(fn));
  if (orphanIdx < known.length) {
    known[orphanIdx].hits = addSaturating(known[orphanIdx].hits, hits);
    return;
  }

  let orphans = fileRecord.orphanFunctions.get(name);
  if (orphans === undefined) {
    orphans = [];
    fileRecord.orphanFunctions.set(name, orphans);
  }
  const slotIdx = orphanIdx - known.length;
  if (slotIdx >= orphans.length) {
    if (fileRecord.functions.size + countOrphanFunctions(fileRecord.orphanFunctions) >= MAX_FUNCTIONS_PER_FILE) {
      throw new LcovMergeError(`${where}: ${fileRecord.path} exceeds ${MAX_FUNCTIONS_PER_FILE} FNDA records`);
    }
    orphans.push(hits);
  } else {
    orphans[slotIdx] = addSaturating(orphans[slotIdx], hits);
  }
}

function flushBlockFunctions(fileRecord, blockFns, blockFndas, where) {
  const blockEntriesByName = registerBlockFnDeclarations(fileRecord, blockFns, where);
  const usedInBlock = new Map();
  const orphanSlotByName = new Map();
  let declaredByName = null;

  for (const { hits, name } of blockFndas) {
    const blockEntries = blockEntriesByName.get(name);
    const blockIdx = usedInBlock.get(name) ?? 0;
    if (blockEntries !== undefined && blockIdx < blockEntries.length) {
      usedInBlock.set(name, blockIdx + 1);
      blockEntries[blockIdx].hits = addSaturating(blockEntries[blockIdx].hits, hits);
      continue;
    }

    if (declaredByName === null) {
      declaredByName = buildDeclaredByNameIndex(fileRecord.functions);
    }
    const orphanIdx = orphanSlotByName.get(name) ?? 0;
    orphanSlotByName.set(name, orphanIdx + 1);
    applyUnmatchedFnda(fileRecord, name, hits, orphanIdx, blockEntries, declaredByName, where);
  }
}

function assertNoOrphanFunctions(mergedFiles) {
  for (const record of mergedFiles.values()) {
    if (record.orphanFunctions && record.orphanFunctions.size > 0) {
      const [firstName] = record.orphanFunctions.keys();
      throw new LcovMergeError(`${record.path}: FNDA record for "${firstName}" has no matching FN declaration`);
    }
  }
}

function dispatchLcovRecord(prefix, suffix, state, where) {
  const { current, blockFns, blockFndas } = state;
  if (prefix === 'DA') {
    parseDaRecord(current, suffix, where);
  } else if (prefix === 'BRDA') {
    parseBrdaRecord(current, suffix, where);
  } else if (prefix === 'FN') {
    parseFnRecord(blockFns, current.path, suffix, where);
  } else if (prefix === 'FNDA') {
    parseFndaRecord(blockFndas, current.path, suffix, where);
  } else if (SUMMARY_PREFIXES.has(prefix)) {
    parseStrictNonNegativeInt(suffix, `${where} ${prefix}`);
  } else if (prefix !== 'VER') {
    throw new LcovMergeError(`${where}: unsupported LCOV record "${prefix}"`);
  }
}

/**
 * Parses one LCOV text payload and merges its records into `mergedFiles` (Map<srcPath, FileRecord>).
 *
 * @param {string} text
 * @param {Map<string, unknown>} mergedFiles
 * @param {{ label?: string, root?: string, verifyPaths?: boolean, srcRealPath?: string | null, rootRealPosix?: string | null, pathCache?: Map<string, string> }} [options]
 * @returns {number}
 */
export function parseAndMergeLcov(
  text,
  mergedFiles,
  { label = '<input>', root = ROOT_DEFAULT, verifyPaths = true, srcRealPath = null, rootRealPosix, pathCache } = {}
) {
  const resolvedRootRealPosix = rootRealPosix === undefined ? resolveRealPosixPath(root) : rootRealPosix;
  const lines = text.split(/\r?\n/);
  const state = { current: null, blockFns: [], blockFndas: [] };
  let recordCount = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    if (rawLine === '') continue;
    const where = `${label}:${i + 1}`;

    if (rawLine === 'end_of_record') {
      if (state.current === null) {
        throw new LcovMergeError(`${where}: unexpected end_of_record without SF`);
      }
      flushBlockFunctions(state.current, state.blockFns, state.blockFndas, where);
      state.current = null;
      state.blockFns.length = 0;
      state.blockFndas.length = 0;
      recordCount += 1;
      continue;
    }

    const colonIdx = rawLine.indexOf(':');
    if (colonIdx <= 0) {
      throw new LcovMergeError(`${where}: malformed LCOV line "${rawLine.slice(0, 80)}"`);
    }
    const prefix = rawLine.slice(0, colonIdx);
    const suffix = rawLine.slice(colonIdx + 1);

    if (prefix === 'TN') continue;

    if (prefix === 'SF') {
      if (state.current !== null) {
        throw new LcovMergeError(`${where}: nested SF record before end_of_record`);
      }
      let normalized = pathCache?.get(suffix);
      if (normalized === undefined) {
        try {
          normalized = normalizeSourcePath(suffix, {
            root,
            verifyPaths,
            srcRealPath,
            rootRealPosix: resolvedRootRealPosix,
          });
        } catch (error) {
          if (!(error instanceof OutsideSrcPathError)) throw error;
          normalized = OUTSIDE_SRC;
        }
        pathCache?.set(suffix, normalized);
      }
      if (normalized === OUTSIDE_SRC) {
        // Parsed and checked like any record, then dropped at end_of_record.
        state.current = createEmptyFileRecord(suffix);
        state.blockFns.length = 0;
        state.blockFndas.length = 0;
        continue;
      }
      let record = mergedFiles.get(normalized);
      if (record === undefined) {
        if (mergedFiles.size >= MAX_SOURCE_FILES) {
          throw new LcovMergeError(`${where}: merged report exceeds ${MAX_SOURCE_FILES} source files`);
        }
        record = createEmptyFileRecord(normalized);
        mergedFiles.set(normalized, record);
      }
      state.current = record;
      state.blockFns.length = 0;
      state.blockFndas.length = 0;
      continue;
    }

    if (state.current === null) {
      throw new LcovMergeError(`${where}: record "${prefix}" appeared outside SF...end_of_record`);
    }
    dispatchLcovRecord(prefix, suffix, state, where);
  }

  if (state.current !== null) {
    throw new LcovMergeError(`${label}: truncated LCOV file (missing end_of_record for ${state.current.path})`);
  }
  return recordCount;
}

/** Serializes the merged coverage map into deterministic LCOV text with recomputed summary counts. */
export function serializeLcov(mergedFiles) {
  assertNoOrphanFunctions(mergedFiles);
  const sortedPaths = [...mergedFiles.keys()].sort(compareCodeUnits);
  const chunks = [];

  for (const filePath of sortedPaths) {
    const record = mergedFiles.get(filePath);
    const fns = [...record.functions.values()].sort(
      (a, b) => a.line - b.line || compareCodeUnits(a.name, b.name) || a.intraOcc - b.intraOcc
    );
    const daEntries = [...record.lines.entries()].sort((a, b) => a[0] - b[0]);
    const brdaEntries = [...record.branches.values()].sort(
      (a, b) => a.line - b.line || compareToken(a.block, b.block) || compareToken(a.branch, b.branch)
    );

    const fnh = fns.filter((fn) => fn.hits > 0).length;
    const lh = daEntries.filter(([, hits]) => hits > 0).length;
    const brh = brdaEntries.filter((br) => br.taken !== null && br.taken > 0).length;

    chunks.push('TN:', `SF:${filePath}`);
    for (const fn of fns) {
      chunks.push(`FN:${fn.line},${fn.name}`);
    }
    chunks.push(`FNF:${fns.length}`, `FNH:${fnh}`);
    for (const fn of fns) chunks.push(`FNDA:${fn.hits},${fn.name}`);
    for (const [line, hits] of daEntries) chunks.push(`DA:${line},${hits}`);
    chunks.push(`LF:${daEntries.length}`, `LH:${lh}`);
    for (const br of brdaEntries) {
      chunks.push(`BRDA:${br.line},${br.block},${br.branch},${br.taken === null ? '-' : br.taken}`);
    }
    chunks.push(`BRF:${brdaEntries.length}`, `BRH:${brh}`, 'end_of_record');
  }

  return chunks.length === 0 ? '' : `${chunks.join('\n')}\n`;
}

function pct(covered, total) {
  if (total === 0) return 100;
  return Math.round((covered / total) * 10_000) / 100;
}

/** Computes global line, function, and branch totals for the merged coverage map. */
export function summarizeCoverage(mergedFiles, shardCount) {
  assertNoOrphanFunctions(mergedFiles);
  let coveredFiles = 0;
  let linesTotal = 0;
  let linesCovered = 0;
  let functionsTotal = 0;
  let functionsCovered = 0;
  let branchesTotal = 0;
  let branchesCovered = 0;

  for (const record of mergedFiles.values()) {
    let fileLineHits = 0;
    for (const hits of record.lines.values()) {
      linesTotal += 1;
      if (hits > 0) {
        linesCovered += 1;
        fileLineHits += 1;
      }
    }
    if (fileLineHits > 0) coveredFiles += 1;

    for (const fn of record.functions.values()) {
      functionsTotal += 1;
      if (fn.hits > 0) functionsCovered += 1;
    }
    for (const br of record.branches.values()) {
      branchesTotal += 1;
      if (br.taken !== null && br.taken > 0) branchesCovered += 1;
    }
  }

  return {
    shards: shardCount,
    files: mergedFiles.size,
    coveredFiles,
    lines: { total: linesTotal, covered: linesCovered, pct: pct(linesCovered, linesTotal) },
    functions: { total: functionsTotal, covered: functionsCovered, pct: pct(functionsCovered, functionsTotal) },
    branches: { total: branchesTotal, covered: branchesCovered, pct: pct(branchesCovered, branchesTotal) },
  };
}

/** Formats a Markdown table suitable for GitHub Actions step summaries. */
export function formatMarkdownSummary(summary) {
  return [
    '### Merged LCOV Coverage',
    '',
    `Shards merged: ${summary.shards} | Source files: ${summary.files} (${summary.coveredFiles} executed)`,
    '',
    '| Metric | Covered | Total | Coverage |',
    '| --- | ---: | ---: | ---: |',
    `| Lines | ${summary.lines.covered} | ${summary.lines.total} | ${summary.lines.pct.toFixed(2)}% |`,
    `| Functions | ${summary.functions.covered} | ${summary.functions.total} | ${summary.functions.pct.toFixed(2)}% |`,
    `| Branches | ${summary.branches.covered} | ${summary.branches.total} | ${summary.branches.pct.toFixed(2)}% |`,
    '',
  ].join('\n');
}

/** Discovers `.info` files inside `dir` up to `MAX_WALK_DEPTH` and `MAX_WALK_ENTRIES`, refusing symlinks. */
export function discoverLcovFiles(dir, { maxEntries = MAX_WALK_ENTRIES } = {}) {
  let rootStat;
  try {
    rootStat = fs.lstatSync(dir);
  } catch (error) {
    throw new LcovMergeError(`cannot inspect input directory ${dir}: ${error.message}`, EXIT_POLICY_FAILURE);
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new LcovMergeError(`input directory must be a non-symlink directory: ${dir}`);
  }

  const found = [];
  let visitedEntries = 0;
  const walk = (currentDir, depth) => {
    if (depth > MAX_WALK_DEPTH) {
      throw new LcovMergeError(`input directory nesting exceeds ${MAX_WALK_DEPTH} levels at ${currentDir}`);
    }
    const entries = fs.readdirSync(currentDir, { withFileTypes: true }).sort((a, b) => compareCodeUnits(a.name, b.name));
    for (const entry of entries) {
      visitedEntries += 1;
      if (visitedEntries > maxEntries) {
        throw new LcovMergeError(`input directory entry count exceeds ${maxEntries}`);
      }
      const fullPath = path.join(currentDir, entry.name);
      const stat = fs.lstatSync(fullPath);
      if (stat.isSymbolicLink()) {
        throw new LcovMergeError(`refusing symlink in coverage input directory: ${fullPath}`);
      }
      if (stat.isDirectory()) {
        walk(fullPath, depth + 1);
      } else if (stat.isFile() && entry.name.endsWith('.info')) {
        if (found.length >= MAX_INPUT_FILES) {
          throw new LcovMergeError(`discovered LCOV files exceed ${MAX_INPUT_FILES}`);
        }
        found.push(fullPath);
      }
    }
  };

  walk(dir, 0);
  return found.sort(compareCodeUnits);
}

function readBoundedLcovFile(filePath, state) {
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch (error) {
    throw new LcovMergeError(`cannot read LCOV file ${filePath}: ${error.message}`, EXIT_POLICY_FAILURE);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new LcovMergeError(`coverage input must be a regular non-symlink file: ${filePath}`);
  }
  if (stat.size === 0) {
    throw new LcovMergeError(`LCOV file is empty: ${filePath}`, EXIT_POLICY_FAILURE);
  }
  if (stat.size > MAX_INPUT_BYTES_PER_FILE) {
    throw new LcovMergeError(`LCOV file exceeds ${MAX_INPUT_BYTES_PER_FILE} bytes: ${filePath}`);
  }
  state.totalBytes += stat.size;
  if (state.totalBytes > MAX_TOTAL_INPUT_BYTES) {
    throw new LcovMergeError(`total LCOV input exceeds ${MAX_TOTAL_INPUT_BYTES} bytes`);
  }
  return fs.readFileSync(filePath, 'utf8');
}

/**
 * Reads, validates, and merges a list of LCOV files.
 *
 * @param {string[]} inputFiles
 * @param {{ expected?: number | null, minFiles?: number, root?: string, verifyPaths?: boolean }} [options]
 */
export function mergeLcovFiles(inputFiles, { expected = null, minFiles = 1, root = ROOT_DEFAULT, verifyPaths = true } = {}) {
  const uniqueFiles = [...new Set(inputFiles.map((file) => path.resolve(file)))].sort(compareCodeUnits);
  if (uniqueFiles.length === 0) {
    throw new LcovMergeError('no LCOV input files provided', EXIT_POLICY_FAILURE);
  }
  if (uniqueFiles.length > MAX_INPUT_FILES) {
    throw new LcovMergeError(`input file count ${uniqueFiles.length} exceeds ${MAX_INPUT_FILES}`);
  }
  if (expected !== null && uniqueFiles.length !== expected) {
    throw new LcovMergeError(`expected ${expected} LCOV shard files, found ${uniqueFiles.length}`, EXIT_POLICY_FAILURE);
  }

  const srcDir = path.join(path.resolve(root), 'src');
  const rootRealPosix = resolveRealPosixPath(root);
  const srcRealPath = verifyPaths && fs.existsSync(srcDir) ? fs.realpathSync(srcDir) : null;
  if (verifyPaths && srcRealPath === null) {
    throw new LcovMergeError(`source root directory does not exist: ${srcDir}`, EXIT_POLICY_FAILURE);
  }

  const mergedFiles = new Map();
  const pathCache = new Map();
  const byteState = { totalBytes: 0 };
  for (const filePath of uniqueFiles) {
    const text = readBoundedLcovFile(filePath, byteState);
    const records = parseAndMergeLcov(text, mergedFiles, {
      label: filePath,
      root,
      verifyPaths,
      srcRealPath,
      rootRealPosix,
      pathCache,
    });
    if (records === 0) {
      throw new LcovMergeError(`LCOV file contains no SF records: ${filePath}`, EXIT_POLICY_FAILURE);
    }
  }

  const summary = summarizeCoverage(mergedFiles, uniqueFiles.length);
  if (summary.files < minFiles) {
    throw new LcovMergeError(`merged coverage has ${summary.files} source files, below minimum ${minFiles}`, EXIT_POLICY_FAILURE);
  }
  if (summary.lines.total === 0 || summary.lines.covered === 0) {
    throw new LcovMergeError(
      `merged coverage has zero covered lines (${summary.lines.covered}/${summary.lines.total})`,
      EXIT_POLICY_FAILURE
    );
  }

  return { lcov: serializeLcov(mergedFiles), summary };
}

function parseCliArgs(argv) {
  const options = {
    inputDir: null,
    out: null,
    summaryJson: null,
    summaryMd: null,
    expected: null,
    minFiles: 1,
    root: ROOT_DEFAULT,
    verifyPaths: true,
    files: [],
  };

  const nextValue = (flag, index) => {
    const val = argv[index + 1];
    if (val === undefined || val.trim() === '' || val.startsWith('--')) {
      throw new LcovMergeError(`${flag} requires a non-empty value`);
    }
    return val;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--input-dir') {
      options.inputDir = nextValue(arg, i);
      i += 1;
    } else if (arg === '--out') {
      options.out = nextValue(arg, i);
      i += 1;
    } else if (arg === '--summary-json') {
      options.summaryJson = nextValue(arg, i);
      i += 1;
    } else if (arg === '--summary-md') {
      options.summaryMd = nextValue(arg, i);
      i += 1;
    } else if (arg === '--expected') {
      options.expected = parseStrictPositiveInt(nextValue(arg, i), '--expected');
      i += 1;
    } else if (arg === '--min-files') {
      options.minFiles = parseStrictPositiveInt(nextValue(arg, i), '--min-files');
      i += 1;
    } else if (arg === '--root') {
      options.root = path.resolve(nextValue(arg, i));
      i += 1;
    } else if (arg === '--verify-paths') {
      options.verifyPaths = true;
    } else if (arg === '--no-verify-paths') {
      options.verifyPaths = false;
    } else if (arg.startsWith('--')) {
      throw new LcovMergeError(`unknown flag "${arg}"`);
    } else {
      options.files.push(arg);
    }
  }

  if (options.out === null) {
    throw new LcovMergeError('--out <lcovPath> is required');
  }
  return options;
}

function writeFileCreatingParent(filePath, content, append = false) {
  const resolved = path.resolve(filePath);
  let existingStat = null;
  try {
    existingStat = fs.lstatSync(resolved);
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      throw new LcovMergeError(`cannot inspect output path ${resolved}: ${error.message}`);
    }
  }
  if (existingStat !== null) {
    if (existingStat.isDirectory()) {
      throw new LcovMergeError(`output path is a directory: ${resolved}`);
    }
    if (!append && existingStat.isSymbolicLink()) {
      throw new LcovMergeError(`refusing symlink output path: ${resolved}`);
    }
  }
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  if (append) {
    fs.appendFileSync(resolved, content, 'utf8');
  } else {
    fs.writeFileSync(resolved, content, 'utf8');
  }
}

function main(argv) {
  const opts = parseCliArgs(argv);
  const discovered = opts.inputDir === null ? [] : discoverLcovFiles(path.resolve(opts.inputDir));
  const inputs = [...discovered, ...opts.files];
  const { lcov, summary } = mergeLcovFiles(inputs, {
    expected: opts.expected,
    minFiles: opts.minFiles,
    root: opts.root,
    verifyPaths: opts.verifyPaths,
  });

  writeFileCreatingParent(opts.out, lcov);
  if (opts.summaryJson !== null) {
    writeFileCreatingParent(opts.summaryJson, `${JSON.stringify(summary, null, 2)}\n`);
  }
  if (opts.summaryMd !== null) {
    writeFileCreatingParent(opts.summaryMd, `${formatMarkdownSummary(summary)}\n`, true);
  }

  console.log(
    `Merged ${summary.shards} LCOV shard(s) across ${summary.files} source files (${summary.coveredFiles} executed): ` +
      `lines ${summary.lines.covered}/${summary.lines.total} (${summary.lines.pct.toFixed(2)}%), ` +
      `functions ${summary.functions.covered}/${summary.functions.total} (${summary.functions.pct.toFixed(2)}%), ` +
      `branches ${summary.branches.covered}/${summary.branches.total} (${summary.branches.pct.toFixed(2)}%).`
  );
  return EXIT_OK;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    if (error instanceof LcovMergeError) {
      console.error(`ci-merge-lcov: ${error.message}`);
      process.exitCode = error.exitCode;
    } else {
      throw error;
    }
  }
}
