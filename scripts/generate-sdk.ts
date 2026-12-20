import { spawn, type SpawnOptions } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildOpenApiDocument } from '../src/lib/api/openapi';
import { normalizeOpenApiForSdk } from './lib/sdk-openapi';
import { resolvePythonGeneratorVenv } from './lib/sdk-venv';

/**
 * Writes the generated parts of the SDKs from the OpenAPI document that `GET /api/v1/openapi.json` serves:
 *   sdk/typescript/src/generated   by openapi-typescript (npm devDependency, pinned in package.json)
 *   sdk/python/filefairy/_generated   by openapi-python-client (pinned with hashes in sdk/python/generator-requirements.txt,
 *                                       installed into a virtual environment under node_modules/.cache on first use)
 * `--check` writes nothing: it generates into a temporary directory and exits 1 when a committed file differs.
 * The hand-written layers (sdk/typescript/src/client.ts, sdk/python/filefairy/client.py) are never touched.
 */

const ROOT_DIR = path.resolve(__dirname, '..');
const TS_GENERATED_DIR = path.join(ROOT_DIR, 'sdk', 'typescript', 'src', 'generated');
const PY_GENERATED_DIR = path.join(ROOT_DIR, 'sdk', 'python', 'filefairy', '_generated');
const PY_REQUIREMENTS = path.join(ROOT_DIR, 'sdk', 'python', 'generator-requirements.txt');
const PY_CONFIG = path.join(ROOT_DIR, 'sdk', 'python', 'generator-config.yml');
const CHECK_FLAG = '--check';
const IGNORED_DIRECTORY = '__pycache__';
const SOURCE_NOTE = 'from the OpenAPI document of GET /api/v1/openapi.json (scripts/generate-sdk.ts). Do not edit; run npm run sdk:generate.';
const VENV_LOCK_WAIT_MS = 300_000;
const VENV_LOCK_POLL_MS = 200;
const VENV_LOCK_STALE_MS = 600_000;
const VENV_LOCK_NO_OWNER_GRACE_MS = 10_000;

function sleepAsync(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function runSubprocess(
  command: string,
  args: readonly string[],
  options: { stdio: 'pipe' | 'inherit'; env?: NodeJS.ProcessEnv }
): Promise<void> {
  return new Promise((resolve, reject) => {
    const spawnOptions: SpawnOptions = {
      stdio: options.stdio === 'inherit' ? 'inherit' : ['ignore', 'pipe', 'pipe'],
      ...(options.env ? { env: options.env } : {}),
    };
    const child = spawn(command, args, spawnOptions);
    const stderrChunks: Buffer[] = [];
    const stdoutChunks: Buffer[] = [];
    if (options.stdio === 'pipe') {
      child.stdout?.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
      child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
    }
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }
      const stderrText = Buffer.concat(stderrChunks).toString('utf8').trim();
      const stdoutText = Buffer.concat(stdoutChunks).toString('utf8').trim();
      const detail = [stderrText, stdoutText].filter(Boolean).join('\n');
      const reason = signal ? `signal ${signal}` : `exit code ${code}`;
      reject(new Error(`${command} failed (${reason})${detail ? `:\n${detail}` : ''}`));
    });
  });
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function tryBreakStaleLock(lockDir: string): void {
  try {
    const stat = fs.statSync(lockDir);
    const ageMs = Date.now() - stat.mtimeMs;
    const ownerPath = path.join(lockDir, 'owner');
    const hasOwner = fs.existsSync(ownerPath);
    const rawOwner = hasOwner ? fs.readFileSync(ownerPath, 'utf8').trim() : '';
    const rawPid = Number(rawOwner.split(':')[0]);
    const isStaleByAge = ageMs > VENV_LOCK_STALE_MS;
    const isAbandonedWithoutOwner = !hasOwner && ageMs > VENV_LOCK_NO_OWNER_GRACE_MS;
    const isOwnerDead = Number.isInteger(rawPid) && rawPid > 0 && !isProcessAlive(rawPid);
    if (isStaleByAge || isAbandonedWithoutOwner || isOwnerDead) {
      fs.rmSync(lockDir, { recursive: true, force: true });
    }
  } catch {
    // Another process may have already removed the lock.
  }
}

async function withDirectoryLock<T>(lockDir: string, fn: () => Promise<T>): Promise<T> {
  fs.mkdirSync(path.dirname(lockDir), { recursive: true });
  const ownerToken = `${process.pid}:${crypto.randomUUID()}`;
  const ownerPath = path.join(lockDir, 'owner');
  const deadline = Date.now() + VENV_LOCK_WAIT_MS;
  while (true) {
    try {
      fs.mkdirSync(lockDir);
      fs.writeFileSync(ownerPath, ownerToken, 'utf8');
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      tryBreakStaleLock(lockDir);
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for SDK Python virtualenv lock: ${lockDir}`);
      }
      await sleepAsync(VENV_LOCK_POLL_MS);
    }
  }
  try {
    return await fn();
  } finally {
    try {
      if (fs.existsSync(ownerPath) && fs.readFileSync(ownerPath, 'utf8').trim() === ownerToken) {
        fs.rmSync(lockDir, { recursive: true, force: true });
      }
    } catch {
      // Lock was already released or replaced.
    }
  }
}

function npmGeneratorVersion(name: string): string {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'node_modules', name, 'package.json'), 'utf8')) as { version: string };
  return manifest.version;
}

function pythonGeneratorVersion(): string {
  const pin = /^openapi-python-client==(\S+)/m.exec(fs.readFileSync(PY_REQUIREMENTS, 'utf8'));
  if (!pin) throw new Error(`${PY_REQUIREMENTS} does not pin openapi-python-client`);
  return pin[1];
}

function listFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && !entry.parentPath.split(path.sep).includes(IGNORED_DIRECTORY))
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)))
    .sort();
}

async function generateTypeScript(specFile: string, outDir: string): Promise<void> {
  const outFile = path.join(outDir, 'schema.d.ts');
  fs.mkdirSync(outDir, { recursive: true });
  await runSubprocess(
    path.join(ROOT_DIR, 'node_modules', '.bin', 'openapi-typescript'),
    [specFile, '-o', outFile, '--default-non-nullable', 'false'],
    { stdio: 'pipe' },
  );
  const header = `// Generated by openapi-typescript ${npmGeneratorVersion('openapi-typescript')} ${SOURCE_NOTE}\n`;
  fs.writeFileSync(outFile, header + fs.readFileSync(outFile, 'utf8'));
}

/** Installs the hashed requirements into the hash-isolated virtual environment unless it already holds exactly this file. */
async function ensurePythonGeneratorEnvironment(): Promise<string> {
  const { requirementsHash, venvDir, binDir, stampFile } = resolvePythonGeneratorVenv(ROOT_DIR);
  const isReady = (): boolean => fs.existsSync(stampFile) && fs.readFileSync(stampFile, 'utf8') === requirementsHash;
  if (isReady()) return binDir;

  return withDirectoryLock(`${venvDir}.lock`, async () => {
    if (isReady()) return binDir;
    fs.rmSync(venvDir, { recursive: true, force: true });
    await runSubprocess('python3', ['-m', 'venv', venvDir], { stdio: 'inherit' });
    await runSubprocess(
      path.join(binDir, 'python'),
      ['-m', 'pip', 'install', '--quiet', '--require-hashes', '--no-deps', '--disable-pip-version-check', '-r', PY_REQUIREMENTS],
      { stdio: 'inherit' },
    );
    fs.writeFileSync(stampFile, requirementsHash);
    return binDir;
  });
}

async function generatePython(specFile: string, outDir: string): Promise<void> {
  const binDir = await ensurePythonGeneratorEnvironment();
  const version = pythonGeneratorVersion();
  await runSubprocess(
    path.join(binDir, 'openapi-python-client'),
    ['generate', '--path', specFile, '--meta', 'none', '--config', PY_CONFIG, '--output-path', outDir],
    // ruff, which the generator runs on its output, is found through PATH; PYTHONHASHSEED keeps the output order fixed and RUFF_NO_CACHE keeps a .ruff_cache out of it.
    { stdio: 'pipe', env: { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`, PYTHONHASHSEED: '0', RUFF_NO_CACHE: 'true' } },
  );
  const header = `# Generated by openapi-python-client ${version} ${SOURCE_NOTE}\n`;
  for (const file of listFiles(outDir)) {
    const target = path.join(outDir, file);
    fs.writeFileSync(target, header + fs.readFileSync(target, 'utf8'));
  }
}

/** Names every file that is missing, extra or different between the committed directory and a fresh one. */
function differences(committedDir: string, freshDir: string): string[] {
  const committed = new Set(listFiles(committedDir));
  const fresh = new Set(listFiles(freshDir));
  const problems: string[] = [];
  for (const file of [...new Set([...committed, ...fresh])].sort()) {
    const shown = path.relative(ROOT_DIR, path.join(committedDir, file));
    if (!fresh.has(file)) problems.push(`${shown} is no longer generated`);
    else if (!committed.has(file)) problems.push(`${shown} is not committed`);
    else if (!fs.readFileSync(path.join(committedDir, file)).equals(fs.readFileSync(path.join(freshDir, file)))) problems.push(`${shown} differs`);
  }
  return problems;
}

function replaceDirectory(target: string, source: string): void {
  fs.rmSync(target, { recursive: true, force: true });
  fs.cpSync(source, target, { recursive: true });
  console.log(`wrote ${path.relative(ROOT_DIR, target)}`);
}

async function main(): Promise<void> {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'easyconvert-sdk-'));
  try {
    const specFile = path.join(work, 'openapi.json');
    fs.writeFileSync(specFile, JSON.stringify(normalizeOpenApiForSdk(buildOpenApiDocument()), null, 2));
    const targets = [
      { committed: TS_GENERATED_DIR, fresh: path.join(work, 'typescript'), generate: generateTypeScript },
      { committed: PY_GENERATED_DIR, fresh: path.join(work, 'python'), generate: generatePython },
    ];
    await Promise.all(targets.map((target) => target.generate(specFile, target.fresh)));
    if (!process.argv.includes(CHECK_FLAG)) {
      for (const target of targets) replaceDirectory(target.committed, target.fresh);
      return;
    }
    const problems = targets.flatMap((target) => differences(target.committed, target.fresh));
    for (const problem of problems) console.error(problem);
    if (problems.length > 0) {
      console.error('The generated SDK is out of date; run npm run sdk:generate');
      process.exitCode = 1;
    }
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

void main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
