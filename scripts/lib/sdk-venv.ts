import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const PY_VENV_STAMP_FILE = 'requirements.sha256';
export const PY_VENV_PREFIX = 'easyconvert-sdk-python-generator';

export interface PythonGeneratorVenvInfo {
  requirementsPath: string;
  requirementsHash: string;
  hashPrefix: string;
  venvDir: string;
  binDir: string;
  pythonBin: string;
  legacyPythonBin: string;
  stampFile: string;
}

export function sha256Hex(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('hex');
}

/**
 * Resolves the requirements-hash-isolated virtualenv path for the Python SDK generator.
 * Keying the cache directory by the first 8 hex chars of `generator-requirements.txt`'s SHA-256
 * prevents concurrent worktrees sharing `node_modules/.cache` from deleting or overwriting each other's venvs.
 */
export function resolvePythonGeneratorVenv(rootDir: string): PythonGeneratorVenvInfo {
  const requirementsPath = path.join(rootDir, 'sdk', 'python', 'generator-requirements.txt');
  const requirementsHash = sha256Hex(fs.readFileSync(requirementsPath));
  const hashPrefix = requirementsHash.slice(0, 8);
  const cacheRoot = path.join(rootDir, 'node_modules', '.cache');
  const venvDir = path.join(cacheRoot, `${PY_VENV_PREFIX}-${hashPrefix}`);
  const binDir = path.join(venvDir, 'bin');
  return {
    requirementsPath,
    requirementsHash,
    hashPrefix,
    venvDir,
    binDir,
    pythonBin: path.join(binDir, 'python'),
    legacyPythonBin: path.join(cacheRoot, PY_VENV_PREFIX, 'bin', 'python'),
    stampFile: path.join(venvDir, PY_VENV_STAMP_FILE),
  };
}
