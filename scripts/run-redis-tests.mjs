#!/usr/bin/env node
/**
 * Runs all Redis-backed Vitest suites serially against the shared Redis database:
 * 1) One `vitest run --no-file-parallelism` invocation for all auto-discovered full-file Redis suites
 *    (eliminating redundant Vitest cold starts while preserving strict file-level serial isolation).
 * 2) One `vitest run` invocation per `-t`-filtered Redis suite.
 *
 * Full-file Redis suites are discovered automatically from `tests/**\/*.test.ts` (matching either
 * `*-redis.test.ts` / `*.redis.test.ts` naming or `REDIS_URL`-gated describe/it blocks) plus the small
 * set of dual-mode suites that also exercise Redis when `REDIS_URL` is configured.
 * `tests/redis-suites-registered.test.ts` imports `REDIS_TEST_SUITES` and
 * `FILTERED_REDIS_TEST_SUITES` from this file to enforce coverage.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TESTS_DIR = path.join(REPO_ROOT, 'tests');

const GATE_FIXTURE_FILES = new Set([
  'tests/redis-suites-registered.test.ts',
  'tests/guard-anti-cheat-rules.test.ts',
]);

/** Dual-mode suites that run without a `REDIS_URL` skip gate but also execute Redis paths when `REDIS_URL` is set. */
const DUAL_MODE_REDIS_SUITES = [
  'tests/billing-erasure.test.ts',
  'tests/billing-subscription-store.test.ts',
  'tests/count-accounts.test.ts',
  'tests/leader-lock-renew.test.ts',
  'tests/named-task-jobs.test.ts',
  'tests/unverified-account-purge.test.ts',
];

export const FILTERED_REDIS_TEST_SUITES = [
  {
    file: 'tests/phase-1-queue-sandbox-lifecycle.test.ts',
    pattern: 'pops waiting jobs|schedules delayed jobs|records and lists dead letters',
  },
  {
    file: 'tests/queue-engine-hardening.test.ts',
    pattern: '2\\. Real Redis Priority ZSET',
  },
];

const FILTERED_SUITE_FILES = new Set(FILTERED_REDIS_TEST_SUITES.map((entry) => entry.file));
const REDIS_SUITE_NAME_RE = /(?:^|\/)[^/]+[-.]redis\.test\.ts$/;
const REDIS_URL_REF = String.raw`(?:process\.env\.)?REDIS_URL`;
const DIRECT_REDIS_GATE = new RegExp(
  [
    String.raw`\bskipIf\(\s*!\s*(?:${REDIS_URL_REF}|Boolean\(\s*${REDIS_URL_REF}\s*\))\s*\)`,
    String.raw`\brunIf\(\s*(?:(?:!!\s*)?${REDIS_URL_REF}|Boolean\(\s*${REDIS_URL_REF}\s*\))\s*\)`,
  ].join('|')
);
const POSITIVE_ALIAS_DECL = new RegExp(
  String.raw`\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*(?:(?:!!\s*)?process\.env\.REDIS_URL|Boolean\(\s*${REDIS_URL_REF}\s*\))\s*;`,
  'g'
);
const NEGATED_ALIAS_DECL = new RegExp(
  String.raw`\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*!\s*(?:${REDIS_URL_REF}|Boolean\(\s*${REDIS_URL_REF}\s*\))\s*;`,
  'g'
);

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const REGEX_PREFIX_KEYWORDS = new Set([
  'return', 'case', 'throw', 'in', 'of', 'typeof', 'void', 'delete', 'new', 'yield', 'await', 'else', 'do', 'default',
]);
const CONTROL_HEADER_KEYWORDS = new Set(['if', 'while', 'for', 'with']);
const REGEX_PREFIX_TOKENS = new Set([
  '=', '(', '[', '{', '}', ',', ';', ':', '!', '&', '|', '?', '+', '-', '*', '%', '^', '~', '<', '>', 'control)',
]);

function skipQuotedLiteral(source, start, quote) {
  let i = start + 1;
  while (i < source.length) {
    if (source[i] === '\\') {
      i += 2;
      continue;
    }
    if (source[i] === quote) return i + 1;
    i += 1;
  }
  return source.length;
}

function skipRegexLiteral(source, start) {
  let i = start + 1;
  let inClass = false;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '[') inClass = true;
    else if (ch === ']') inClass = false;
    else if (ch === '/' && !inClass) return i + 1;
    else if (ch === '\n' || ch === '\r') return i;
    i += 1;
  }
  return source.length;
}

function canStartRegex(prevToken, prevWord) {
  if (!prevToken) return true;
  if (REGEX_PREFIX_TOKENS.has(prevToken)) return true;
  return REGEX_PREFIX_KEYWORDS.has(prevWord);
}

function consumeTemplateSegment(source, start, templateBraceDepths) {
  let i = start;
  let chunk = ' ';
  while (i < source.length) {
    if (source[i] === '\\') {
      i += 2;
      continue;
    }
    if (source[i] === '`') {
      return { nextIndex: i + 1, chunk, enteredExpr: false };
    }
    if (source[i] === '$' && source[i + 1] === '{') {
      templateBraceDepths.push(0);
      return { nextIndex: i + 2, chunk: `${chunk} `, enteredExpr: true };
    }
    if (source[i] === '\n') chunk += '\n';
    i += 1;
  }
  return { nextIndex: source.length, chunk, enteredExpr: false };
}

/**
 * Strips comments and string/template/regex literal contents from JS/TS source while preserving code tokens and newlines,
 * so fixture strings quoting `skipIf(!process.env.REDIS_URL)` are never mistaken for live Redis mode gates.
 * Must stay zero-dependency because `scripts/ci-paths-filter.mjs` imports this module before `npm ci`.
 */
export function stripStringsAndComments(source) {
  let out = '';
  let i = 0;
  let prevToken = '';
  let prevWord = '';
  const templateBraceDepths = [];
  const parenIsControl = [];

  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === '/' && next === '/') {
      const nl = source.indexOf('\n', i + 2);
      if (nl === -1) break;
      out += '\n';
      i = nl + 1;
      continue;
    }

    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      const stop = end === -1 ? source.length : end + 2;
      out += source.slice(i, stop).replace(/[^\n]/g, ' ');
      i = stop;
      continue;
    }

    if (ch === '\'' || ch === '"') {
      out += ' ';
      prevToken = ch;
      prevWord = '';
      i = skipQuotedLiteral(source, i, ch);
      continue;
    }

    if (ch === '`') {
      const res = consumeTemplateSegment(source, i + 1, templateBraceDepths);
      out += res.chunk;
      prevToken = res.enteredExpr ? '{' : '`';
      prevWord = '';
      i = res.nextIndex;
      continue;
    }

    if (ch === '/' && canStartRegex(prevToken, prevWord)) {
      out += ' ';
      prevToken = '/';
      prevWord = '';
      i = skipRegexLiteral(source, i);
      continue;
    }

    if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
      out += ch + next;
      prevToken = ch + next;
      prevWord = '';
      i += 2;
      continue;
    }

    if (ch === '(') {
      parenIsControl.push(CONTROL_HEADER_KEYWORDS.has(prevWord));
      out += ch;
      prevToken = '(';
      prevWord = '';
      i += 1;
      continue;
    }

    if (ch === ')') {
      const isControl = parenIsControl.length > 0 ? parenIsControl.pop() : false;
      out += ch;
      prevToken = isControl ? 'control)' : ')';
      prevWord = '';
      i += 1;
      continue;
    }

    if (templateBraceDepths.length > 0 && ch === '{') {
      templateBraceDepths[templateBraceDepths.length - 1] += 1;
    } else if (templateBraceDepths.length > 0 && ch === '}') {
      const top = templateBraceDepths[templateBraceDepths.length - 1];
      if (top === 0) {
        templateBraceDepths.pop();
        const res = consumeTemplateSegment(source, i + 1, templateBraceDepths);
        out += res.chunk;
        prevToken = res.enteredExpr ? '{' : '`';
        prevWord = '';
        i = res.nextIndex;
        continue;
      }
      templateBraceDepths[templateBraceDepths.length - 1] = top - 1;
    }

    out += ch;
    if (/[A-Za-z0-9_$]/.test(ch)) {
      prevWord = prevToken.length === 1 && /[A-Za-z0-9_$]/.test(prevToken) ? prevWord + ch : ch;
      prevToken = ch;
    } else if (!/\s/.test(ch)) {
      prevToken = ch;
      prevWord = '';
    }
    i += 1;
  }
  return out;
}

export function hasRedisModeGate(source) {
  if (!source.includes('REDIS_URL')) return false;
  const code = stripStringsAndComments(source);
  if (DIRECT_REDIS_GATE.test(code)) return true;
  for (const match of code.matchAll(POSITIVE_ALIAS_DECL)) {
    const id = escapeRegex(match[1]);
    const positiveGate = new RegExp(
      String.raw`\bskipIf\(\s*!\s*(?:${id}|Boolean\(\s*${id}\s*\))\s*\)|\brunIf\(\s*(?:(?:!!\s*)?${id}|Boolean\(\s*${id}\s*\))\s*\)`
    );
    if (positiveGate.test(code)) return true;
  }
  for (const match of code.matchAll(NEGATED_ALIAS_DECL)) {
    const id = escapeRegex(match[1]);
    const negatedGate = new RegExp(String.raw`\bskipIf\(\s*${id}\s*\)|\brunIf\(\s*!\s*${id}\s*\)`);
    if (negatedGate.test(code)) return true;
  }
  return false;
}

/** Auto-discovers all full-file Redis test suites under `testsDir`. */
export function discoverRedisTestSuites(testsDir = TESTS_DIR, repoRoot = REPO_ROOT) {
  const discovered = new Set();
  for (const rel of DUAL_MODE_REDIS_SUITES) {
    if (fs.existsSync(path.join(repoRoot, rel))) {
      discovered.add(rel);
    }
  }
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.name.endsWith('.test.ts')) continue;
      const relative = path.relative(repoRoot, full).split(path.sep).join('/');
      if (GATE_FIXTURE_FILES.has(relative) || FILTERED_SUITE_FILES.has(relative)) continue;
      if (REDIS_SUITE_NAME_RE.test(relative) || hasRedisModeGate(fs.readFileSync(full, 'utf8'))) {
        discovered.add(relative);
      }
    }
  };
  if (fs.existsSync(testsDir)) walk(testsDir);
  return [...discovered].sort();
}

export const REDIS_TEST_SUITES = discoverRedisTestSuites();

export const ALL_REGISTERED_REDIS_SUITES = [
  ...REDIS_TEST_SUITES,
  ...FILTERED_REDIS_TEST_SUITES.map((entry) => entry.file),
];

function runVitest(args) {
  const vitestBin = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'vitest.cmd' : 'vitest'
  );
  const result = spawnSync(vitestBin, ['run', ...args], {
    stdio: 'inherit',
    env: { ...process.env, EASYCONVERT_REDIS_SUITE_FLUSH: '1' },
  });
  if (result.error) {
    console.error(result.error);
    process.exit(1);
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const extraArgs = process.argv.slice(2);
  runVitest(['--no-file-parallelism', ...extraArgs, ...REDIS_TEST_SUITES]);
  for (const suite of FILTERED_REDIS_TEST_SUITES) {
    runVitest(['--no-file-parallelism', ...extraArgs, suite.file, '-t', suite.pattern]);
  }
}
