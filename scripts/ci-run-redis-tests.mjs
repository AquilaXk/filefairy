#!/usr/bin/env node
/**
 * Runs every `vitest run` command registered in `package.json#scripts['test:redis']`
 * with V8 LCOV coverage in isolated per-suite directories and merges them into one
 * repository-relative LCOV report without clobbering earlier runs.
 *
 *   node scripts/ci-run-redis-tests.mjs --coverage-out <path/to/lcov-redis.info> [--root <dir>]
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EXIT_MALFORMED_INPUT,
  EXIT_POLICY_FAILURE,
  LcovMergeError,
  parseAndMergeLcov,
  serializeLcov,
  summarizeCoverage,
} from './ci-merge-lcov.mjs';
import { FILTERED_REDIS_TEST_SUITES, REDIS_TEST_SUITES } from './run-redis-tests.mjs';

const ROOT_DEFAULT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Splits a shell command chain on `&&` outside single or double quotes.
 *
 * @param {string} script
 * @returns {string[]}
 */
export function splitAndChain(script) {
  const parts = [];
  let current = '';
  let quote = null;
  let escaped = false;

  for (let i = 0; i < script.length; i += 1) {
    const ch = script[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      current += ch;
      escaped = true;
      continue;
    }
    if (quote !== null) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '&' && script[i + 1] === '&') {
      parts.push(current.trim());
      current = '';
      i += 1;
      continue;
    }
    current += ch;
  }

  if (escaped || quote !== null) {
    throw new LcovMergeError('test:redis script has an unterminated quote or escape');
  }
  if (script.trim().length > 0) {
    parts.push(current.trim());
  }
  return parts;
}

/**
 * Tokenizes one shell command respecting single quotes, double quotes, and backslash escapes.
 *
 * @param {string} command
 * @returns {string[]}
 */
export function tokenizeCommand(command) {
  const tokens = [];
  let current = '';
  let hasToken = false;
  let quote = null;
  let escaped = false;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (escaped) {
      current += ch;
      hasToken = true;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }

  if (escaped || quote !== null) {
    throw new LcovMergeError(`command has an unterminated quote or escape: ${command}`);
  }
  if (hasToken) {
    tokens.push(current);
  }
  return tokens;
}

/**
 * Parses `package.json#scripts['test:redis']` into argument arrays for the `vitest` binary.
 * Fails closed when any entry is empty or does not invoke `vitest run <args...>`.
 *
 * @param {string} script
 * @returns {string[][]}
 */
export function parseRedisScriptCommands(script) {
  if (typeof script !== 'string' || script.trim() === '') {
    throw new LcovMergeError('test:redis script is empty', EXIT_POLICY_FAILURE);
  }
  const segments = splitAndChain(script);
  if (segments.length === 0) {
    throw new LcovMergeError('test:redis script has no commands', EXIT_POLICY_FAILURE);
  }

  if (segments.length === 1) {
    const tokens = tokenizeCommand(segments[0]);
    if (tokens.length === 2 && tokens[0] === 'node' && tokens[1] === 'scripts/run-redis-tests.mjs') {
      return [
        ...REDIS_TEST_SUITES.map((file) => ['run', file]),
        ...FILTERED_REDIS_TEST_SUITES.map((entry) => ['run', entry.file, '-t', entry.pattern]),
      ];
    }
  }

  return segments.map((segment, index) => {
    const tokens = tokenizeCommand(segment);
    if (tokens.length < 3 || tokens[0] !== 'vitest' || tokens[1] !== 'run') {
      throw new LcovMergeError(
        `test:redis entry ${index + 1} must be "vitest run <args...>", got "${segment}"`,
        EXIT_POLICY_FAILURE
      );
    }
    return tokens.slice(1);
  });
}

/**
 * Groups consecutive unfiltered `['run', '<testFile>']` invocations into single sequential,
 * process-isolated Vitest batches (`--no-file-parallelism --maxWorkers=1`) while keeping
 * flag-bearing invocations (such as `-t "..."`) isolated in their original order.
 *
 * Each plain test file still executes alone against Redis in a fresh forked worker (`isolate: true`),
 * while avoiding repeating full-repo V8 coverage compilation 50+ times.
 *
 * @param {string[][]} commands
 * @returns {string[][]}
 */
export function batchRedisCommands(commands) {
  const batches = [];
  let plainFiles = [];

  const flushPlainFiles = () => {
    if (plainFiles.length === 0) return;
    if (plainFiles.length === 1) {
      batches.push(['run', plainFiles[0]]);
    } else {
      batches.push(['run', '--no-file-parallelism', '--maxWorkers=1', ...plainFiles]);
    }
    plainFiles = [];
  };

  for (const args of commands) {
    const isPlainSingleFile =
      args.length === 2 && args[0] === 'run' && typeof args[1] === 'string' && !args[1].startsWith('-');
    if (isPlainSingleFile) {
      plainFiles.push(args[1]);
    } else {
      flushPlainFiles();
      batches.push([...args]);
    }
  }
  flushPlainFiles();
  return batches;
}

/**
 * Parses CLI flags for `scripts/ci-run-redis-tests.mjs`.
 *
 * @param {string[]} argv
 */
export function parseCliArgs(argv) {
  const options = {
    coverageOut: null,
    root: ROOT_DEFAULT,
    verifyPaths: true,
    dryRun: false,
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
    if (arg === '--coverage-out') {
      options.coverageOut = nextValue(arg, i);
      i += 1;
    } else if (arg === '--root') {
      options.root = path.resolve(nextValue(arg, i));
      i += 1;
    } else if (arg === '--no-verify-paths') {
      options.verifyPaths = false;
    } else if (arg === '--dry-run') {
      options.dryRun = true;
    } else {
      throw new LcovMergeError(`unknown argument: ${arg}`);
    }
  }

  if (!options.dryRun && !options.coverageOut) {
    throw new LcovMergeError('--coverage-out is required');
  }
  return options;
}

/**
 * Executes every parsed `test:redis` vitest command with isolated V8 LCOV output and merges the
 * collected reports into `coverageOut`.
 *
 * @param {{
 *   coverageOut: string,
 *   root?: string,
 *   verifyPaths?: boolean,
 *   vitestBin?: string,
 *   commands?: string[][],
 *   env?: NodeJS.ProcessEnv,
 * }} options
 */
export function runRedisTestsWithCoverage({
  coverageOut,
  root = ROOT_DEFAULT,
  verifyPaths = true,
  vitestBin = path.join(root, 'node_modules', '.bin', 'vitest'),
  commands,
  env = process.env,
}) {
  const resolvedRoot = path.resolve(root);
  const pkgPath = path.join(resolvedRoot, 'package.json');
  const suites =
    commands ??
    parseRedisScriptCommands(JSON.parse(fs.readFileSync(pkgPath, 'utf8')).scripts?.['test:redis'] ?? '');

  if (suites.length === 0) {
    throw new LcovMergeError('no Redis test commands to run', EXIT_POLICY_FAILURE);
  }

  const batches = batchRedisCommands(suites);

  const srcDir = path.join(resolvedRoot, 'src');
  const rootRealPosix = fs.realpathSync(resolvedRoot).replace(/\\/g, '/').replace(/\/+$/, '');
  const srcRealPath = verifyPaths && fs.existsSync(srcDir) ? fs.realpathSync(srcDir) : null;
  if (verifyPaths && srcRealPath === null) {
    throw new LcovMergeError(`source root directory does not exist: ${srcDir}`, EXIT_POLICY_FAILURE);
  }

  const mergedFiles = new Map();
  const pathCache = new Map();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-redis-cov-'));

  try {
    for (let index = 0; index < batches.length; index += 1) {
      const batchArgs = batches[index];
      const partDir = path.join(tempDir, `part-${index + 1}`);
      fs.mkdirSync(partDir, { recursive: true });

      const fullArgs = [
        ...batchArgs,
        '--coverage',
        '--coverage.reporter=lcovonly',
        `--coverage.reportsDirectory=${partDir}`,
      ];

      const result = spawnSync(vitestBin, fullArgs, {
        cwd: resolvedRoot,
        env: { ...env, EASYCONVERT_REDIS_SUITE_FLUSH: env.EASYCONVERT_REDIS_SUITE_FLUSH ?? '1' },
        stdio: 'inherit',
      });
      if (result.error) {
        throw new LcovMergeError(
          `failed to spawn vitest for batch ${index + 1}/${batches.length}: ${result.error.message}`,
          EXIT_POLICY_FAILURE
        );
      }
      if (result.status !== 0) {
        const exitCode = result.status ?? EXIT_POLICY_FAILURE;
        const reason = result.signal ? `terminated by signal ${result.signal}` : `exited with ${exitCode}`;
        throw new LcovMergeError(
          `Redis batch ${index + 1}/${batches.length} (${batchArgs.join(' ')}) ${reason}`,
          exitCode
        );
      }

      const lcovPath = path.join(partDir, 'lcov.info');
      if (!fs.existsSync(lcovPath)) {
        throw new LcovMergeError(
          `Redis batch ${index + 1}/${batches.length} did not write ${lcovPath}`,
          EXIT_POLICY_FAILURE
        );
      }
      const text = fs.readFileSync(lcovPath, 'utf8');
      if (text.trim().length === 0) {
        throw new LcovMergeError(
          `Redis batch ${index + 1}/${batches.length} wrote an empty LCOV report`,
          EXIT_POLICY_FAILURE
        );
      }
      const records = parseAndMergeLcov(text, mergedFiles, {
        label: `redis-batch-${index + 1}`,
        root: resolvedRoot,
        verifyPaths,
        srcRealPath,
        rootRealPosix,
        pathCache,
      });
      if (records === 0) {
        throw new LcovMergeError(
          `Redis batch ${index + 1}/${batches.length} produced zero SF records`,
          EXIT_POLICY_FAILURE
        );
      }
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }

  const summary = summarizeCoverage(mergedFiles, batches.length);
  if (summary.files === 0 || summary.lines.covered === 0) {
    throw new LcovMergeError(
      `merged Redis coverage has zero covered lines (${summary.lines.covered}/${summary.lines.total})`,
      EXIT_POLICY_FAILURE
    );
  }

  const outPath = path.resolve(coverageOut);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, serializeLcov(mergedFiles), 'utf8');
  return { ...summary, suites: suites.length, batches: batches.length };
}

function main() {
  try {
    const options = parseCliArgs(process.argv.slice(2));
    if (options.dryRun) {
      const pkgPath = path.join(path.resolve(options.root), 'package.json');
      const commands = parseRedisScriptCommands(JSON.parse(fs.readFileSync(pkgPath, 'utf8')).scripts?.['test:redis'] ?? '');
      const batches = batchRedisCommands(commands);
      console.log(
        `ci-run-redis-tests: dry-run resolved ${commands.length} suites across ${batches.length} sequential batches`
      );
      return;
    }
    const summary = runRedisTestsWithCoverage(options);
    console.log(
      `ci-run-redis-tests: merged ${summary.suites} Redis suites across ${summary.batches} sequential batches and ${summary.files} source files (${summary.lines.pct.toFixed(2)}% lines)`
    );
  } catch (error) {
    const exitCode = error instanceof LcovMergeError ? error.exitCode : EXIT_MALFORMED_INPUT;
    console.error(`ci-run-redis-tests: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(exitCode);
  }
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main();
}
