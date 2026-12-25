#!/usr/bin/env node
/**
 * Parallel runner for `npm run check`.
 *
 * Runs independent read-only static gates concurrently with buffered per-gate output so stdout/stderr
 * never interleaves, prints a deterministic summary, and exits non-zero if any gate fails.
 *
 * Options:
 *   --serial              Run gates one at a time (equivalent to CHECK_CONCURRENCY=1)
 *   --concurrency <N>     Limit concurrent child processes (default: min(4, max(2, cpus)))
 */

import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NPM_BIN = process.platform === 'win32' ? 'npm.cmd' : 'npm';

export const CHECK_GATES = [
  { name: 'guard:policy-decisions', script: 'guard:policy-decisions' },
  { name: 'guard:lockfile', script: 'guard:lockfile' },
  { name: 'guard:test-durations', script: 'guard:test-durations' },
  { name: 'ci:local-check', script: 'ci:local-check' },
  { name: 'typecheck', script: 'typecheck' },
  { name: 'lint', script: 'lint' },
  { name: 'guard:anti-cheat', script: 'guard:anti-cheat' },
  { name: 'guard:api-surface', script: 'guard:api-surface' },
  { name: 'guard:code-smells', script: 'guard:code-smells' },
];

export function parseConcurrency(argv, env = process.env) {
  if (argv.includes('--serial')) return 1;
  const eqArg = argv.find((arg) => arg.startsWith('--concurrency='));
  const flagIndex = argv.indexOf('--concurrency');
  const raw =
    eqArg !== undefined
      ? eqArg.slice('--concurrency='.length)
      : flagIndex !== -1 && argv[flagIndex + 1]
        ? argv[flagIndex + 1]
        : env.CHECK_CONCURRENCY;
  if (raw !== undefined) {
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed >= 1) return parsed;
  }
  const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  return Math.min(4, Math.max(2, cpus));
}

function runGate(gate) {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    const chunks = [];
    const child = spawn(NPM_BIN, ['run', '--silent', gate.script], {
      cwd: ROOT,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.stderr.on('data', (chunk) => chunks.push(chunk));
    child.on('error', (err) => {
      chunks.push(Buffer.from(`${err.message}\n`, 'utf8'));
      resolve({
        name: gate.name,
        code: 1,
        durationMs: Date.now() - startedAt,
        output: Buffer.concat(chunks).toString('utf8'),
      });
    });
    child.on('close', (code, signal) => {
      resolve({
        name: gate.name,
        code: code ?? (signal ? 1 : 0),
        signal,
        durationMs: Date.now() - startedAt,
        output: Buffer.concat(chunks).toString('utf8'),
      });
    });
  });
}

async function runAll(gates, concurrency) {
  const results = new Array(gates.length);
  let cursor = 0;

  async function worker() {
    while (true) {
      const index = cursor++;
      if (index >= gates.length) return;
      results[index] = await runGate(gates[index]);
    }
  }

  const workerCount = Math.min(concurrency, gates.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const wallStart = Date.now();
  const concurrency = parseConcurrency(process.argv.slice(2));
  const results = await runAll(CHECK_GATES, concurrency);
  const failed = results.filter((r) => r.code !== 0);

  for (const res of results) {
    const status = res.code === 0 ? 'PASS' : 'FAIL';
    const secs = (res.durationMs / 1000).toFixed(2);
    const header = `[${status}] ${res.name} (${secs}s)`;
    if (res.code === 0) {
      console.log(header);
      const trimmed = res.output.trim();
      if (trimmed.length > 0) console.log(trimmed);
    } else {
      console.error(header);
      const trimmed = res.output.trim();
      if (trimmed.length > 0) console.error(trimmed);
    }
  }

  const totalSecs = ((Date.now() - wallStart) / 1000).toFixed(2);
  if (failed.length > 0) {
    console.error(
      `\n[check] ${failed.length}/${results.length} gate(s) failed in ${totalSecs}s: ${failed.map((r) => r.name).join(', ')}`
    );
    process.exit(1);
  }
  console.log(`\n[check] All ${results.length} gates passed in ${totalSecs}s (concurrency=${concurrency}).`);
}
