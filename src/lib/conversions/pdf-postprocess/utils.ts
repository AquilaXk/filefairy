import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_SCHEMA, readConfigVar, type ConfigName } from '../../config';
import { currentEnv } from '../../config/env-parse';
import { activeBinaryOverride } from '../../runtime/binary-overrides';

const REGISTERED_CONFIG_NAMES: ReadonlySet<string> = new Set(CONFIG_SCHEMA.map((spec) => spec.name));

/**
 * Safely resolves an executable binary path by checking:
 * 1. An explicit environment variable override (e.g. QPDF_PATH, SOFFICE_PATH, VERAPDF_PATH)
 * 2. Standard system candidate locations
 * 3. The process PATH directory entries via stat/existsSync (no child process spawned)
 */
export function resolveBinaryPath(
  envVarName: string,
  candidates: string[],
  binName: string
): string | null {
  const selected = activeBinaryOverride(envVarName);
  if (selected !== undefined) return path.isAbsolute(selected) && fs.existsSync(selected) ? selected : null;
  const env = currentEnv();
  if (env[envVarName] !== undefined) {
    const custom = REGISTERED_CONFIG_NAMES.has(envVarName)
      ? (readConfigVar(envVarName as ConfigName) as string | undefined)
      : env[envVarName];
    return custom && fs.existsSync(custom) ? custom : null;
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  const envPath = readConfigVar('PATH') || '';
  const dirs = envPath.split(path.delimiter);
  for (const dir of dirs) {
    if (!dir) continue;
    const fullPath = path.join(dir, binName);
    try {
      if (fs.existsSync(fullPath)) {
        return fullPath;
      }
    } catch {
      // Ignore directory access errors
    }
  }
  return null;
}

const PDF_ACCESS_ENVELOPE_KEYS = new Set([
  'password',
  'passwords',
  'confirmEditRights',
  'sealedPassword',
  'sealedPasswords',
  'sealedProtectPasswords',
  'sealedSignCredentials',
]);

/**
 * Extracts either the nested sub-object `rawOptions[nestedKey]` or flat options from `rawOptions`
 * after stripping PDF decryption and secret-sealing envelope keys.
 */
export function pickPdfOpOptions(rawOptions: unknown, nestedKey: 'sign' | 'redact'): unknown {
  if (typeof rawOptions !== 'object' || rawOptions === null || Array.isArray(rawOptions)) {
    return {};
  }
  const obj = rawOptions as Record<string, unknown>;
  if (nestedKey in obj && obj[nestedKey] !== undefined) {
    return obj[nestedKey];
  }
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (!PDF_ACCESS_ENVELOPE_KEYS.has(key)) copy[key] = value;
  }
  return copy;
}
