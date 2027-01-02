/**
 * Loads `.env.local` and `.env` in non-production Node entrypoints (such as `npm run worker` and `npm run worker:dev`)
 * using Node's built-in `process.loadEnvFile` (Node >= 21.7 / >= 24).
 *
 * Precedence matches Next.js `npm run dev`:
 *   shell environment > `.env.local` > `.env`
 * (`process.loadEnvFile` never overwrites variables that are already set in `process.env`).
 */
import fs from 'node:fs';
import path from 'node:path';

export type LocalEnvSplitBrainCode =
  | 'redis-docker-host-on-bare-metal'
  | 'redis-localhost-in-container'
  | 'storage-dir-missing-shared-mount';

export interface LocalEnvSplitBrainWarning {
  readonly code: LocalEnvSplitBrainCode;
  readonly message: string;
}

export interface LocalEnvSplitBrainOptions {
  readonly cwd?: string;
  /** Override container runtime detection in tests (defaults to checking `/.dockerenv` and `/run/.containerenv`). */
  readonly inContainer?: boolean;
  /** Override filesystem existence probe in tests (defaults to `fs.existsSync`). */
  readonly pathExists?: (targetPath: string) => boolean;
}

const DOCKER_REDIS_HOST = 'redis';
const CONTAINER_SHARED_STORAGE_DIR = '/shared/storage';
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

let splitBrainWarned = false;

function defaultPathExists(targetPath: string): boolean {
  try {
    return fs.existsSync(targetPath);
  } catch {
    return false;
  }
}

function resolveRedisHost(env: Readonly<Record<string, string | undefined>>): string | null {
  const rawUrl = env.REDIS_URL?.trim();
  if (rawUrl) {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.hostname) return parsed.hostname.toLowerCase();
    } catch {
      return null;
    }
  }
  const rawHost = env.REDIS_HOST?.trim();
  return rawHost ? rawHost.toLowerCase() : null;
}

function isSharedStoragePath(storageDir: string): boolean {
  return (
    storageDir === CONTAINER_SHARED_STORAGE_DIR ||
    storageDir.startsWith(`${CONTAINER_SHARED_STORAGE_DIR}/`)
  );
}

/**
 * Detects local development split-brain misconfigurations between host `npm run dev` processes and
 * `docker compose` containers so jobs and artifacts do not silently diverge.
 */
export function detectLocalEnvSplitBrain(
  env: Readonly<Record<string, string | undefined>> = process.env,
  cwdOrOptions: string | LocalEnvSplitBrainOptions = {}
): LocalEnvSplitBrainWarning[] {
  const nodeEnv = env.NODE_ENV;
  if (nodeEnv && nodeEnv !== 'development') return [];

  const options: LocalEnvSplitBrainOptions =
    typeof cwdOrOptions === 'string' ? { cwd: cwdOrOptions } : cwdOrOptions;
  const pathExists = options.pathExists ?? defaultPathExists;
  const inContainer =
    options.inContainer ?? (pathExists('/.dockerenv') || pathExists('/run/.containerenv'));

  const warnings: LocalEnvSplitBrainWarning[] = [];
  const redisHost = resolveRedisHost(env);
  if (!inContainer && redisHost === DOCKER_REDIS_HOST) {
    warnings.push({
      code: 'redis-docker-host-on-bare-metal',
      message:
        '[local-env] REDIS_URL/REDIS_HOST points to Docker hostname "redis" outside a container. Use localhost:6379 on the host or run inside docker compose.',
    });
  } else if (inContainer && redisHost !== null && LOOPBACK_HOSTS.has(redisHost)) {
    warnings.push({
      code: 'redis-localhost-in-container',
      message:
        '[local-env] REDIS_URL/REDIS_HOST points to loopback inside a container, which splits jobs from the compose "redis" service. Use redis://redis:6379 inside docker compose.',
    });
  }

  const storageDir = env.EASYCONVERT_STORAGE_DIR?.trim() || env.STORAGE_DIR?.trim();
  if (!inContainer && storageDir && isSharedStoragePath(storageDir) && !pathExists(storageDir)) {
    warnings.push({
      code: 'storage-dir-missing-shared-mount',
      message: `[local-env] Storage directory "${storageDir}" does not exist on the host. Unset EASYCONVERT_STORAGE_DIR/STORAGE_DIR or point it to ./.easyconvert/storage so local dev shares artifacts with docker compose.`,
    });
  }

  return warnings;
}

function writeWarningToStderr(message: string): void {
  process.stderr.write(`${message}\n`);
}

/** Emits any detected local split-brain warnings at most once per process in development. */
export function warnLocalEnvSplitBrainOnce(
  env: Readonly<Record<string, string | undefined>> = process.env,
  cwdOrOptions: string | LocalEnvSplitBrainOptions = {},
  warn: (message: string) => void = writeWarningToStderr
): readonly LocalEnvSplitBrainWarning[] {
  if (splitBrainWarned) return [];
  const warnings = detectLocalEnvSplitBrain(env, cwdOrOptions);
  if (warnings.length === 0) return [];
  splitBrainWarned = true;
  for (const warning of warnings) {
    warn(warning.message);
  }
  return warnings;
}

/** Resets the process-wide once-only warning latch for isolated unit tests. */
export function resetLocalEnvSplitBrainWarningForTests(): void {
  splitBrainWarned = false;
}

export function loadLocalEnvFiles(cwd: string = process.cwd()): void {
  // Only load local dotenv files in development (or when NODE_ENV is unset), never in production or other explicit modes.
  const nodeEnv = process.env.NODE_ENV;
  if (nodeEnv && nodeEnv !== 'development') return;
  if (typeof process.loadEnvFile !== 'function') return;
  for (const filename of ['.env.local', '.env']) {
    const filePath = path.join(cwd, filename);
    let isRegularFile = false;
    try {
      isRegularFile = fs.statSync(filePath).isFile();
    } catch {
      isRegularFile = false;
    }
    if (isRegularFile) {
      process.loadEnvFile(filePath);
    }
  }
  warnLocalEnvSplitBrainOnce(process.env, { cwd });
}

loadLocalEnvFiles();
