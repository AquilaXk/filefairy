import crypto from 'node:crypto';
import fs from 'node:fs';
import type Redis from 'ioredis';
import { AuthStoreUnavailableError, failClosed } from '../auth/store-unavailable';
import { createConfiguredRedisClientForRole, hasConfiguredRedisForRole } from '../redis/client-factory';
import { readyGatedRedis } from '../redis/when-ready';
import type { IStorageBackend } from '../storage/types';
import { EXPORT_OPERATIONS, IMPORT_OPERATIONS, type GraphOperation } from '../jobs/graph-operations';

export const MAX_SANDBOX_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_SANDBOX_HASHES_PER_ACCOUNT = 32;
export const MAX_SANDBOX_LABEL_LENGTH = 128;
export const SANDBOX_RESPONSE_HEADER = 'X-FileFairy-Sandbox';

const MAX_IN_MEMORY_SANDBOX_USERS = 10_000;
const MD5_HEX_RE = /^[0-9a-fA-F]{32}$/;
const SHA256_HEX_RE = /^[0-9a-fA-F]{64}$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

const REGISTER_SANDBOX_HASH_LUA = `
if redis.call('HEXISTS', KEYS[1], ARGV[1]) == 0 and redis.call('HLEN', KEYS[1]) >= tonumber(ARGV[2]) then
  return 'LIMIT_REACHED'
end
redis.call('HSET', KEYS[1], ARGV[1], ARGV[3])
return 'OK'
`;

export type SandboxHashAlgorithm = 'md5' | 'sha256';

export interface SandboxHashEntry {
  hash: string;
  algorithm: SandboxHashAlgorithm;
  label?: string;
  createdAt: number;
}

export class SandboxHashValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SandboxHashValidationError';
  }
}

export class SandboxHashLimitError extends Error {
  constructor(message = `Sandbox hash allowlist limit of ${MAX_SANDBOX_HASHES_PER_ACCOUNT} entries reached.`) {
    super(message);
    this.name = 'SandboxHashLimitError';
  }
}

export class SandboxFileRejectedError extends Error {
  readonly status: 403 | 413;
  readonly code: 'sandbox_file_not_allowed' | 'sandbox_file_too_large';

  constructor(message: string, status: 403 | 413, code: 'sandbox_file_not_allowed' | 'sandbox_file_too_large') {
    super(message);
    this.name = 'SandboxFileRejectedError';
    this.status = status;
    this.code = code;
  }
}

/** Validates and normalizes an MD5 (32-hex) or SHA-256 (64-hex) digest to lowercase. */
export function normalizeSandboxHash(raw: unknown): { hash: string; algorithm: SandboxHashAlgorithm } | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (MD5_HEX_RE.test(trimmed)) {
    return { hash: trimmed.toLowerCase(), algorithm: 'md5' };
  }
  if (SHA256_HEX_RE.test(trimmed)) {
    return { hash: trimmed.toLowerCase(), algorithm: 'sha256' };
  }
  return null;
}

/** Validates an optional caller label for a sandbox hash allowlist entry. */
export function validateSandboxLabel(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') {
    throw new SandboxHashValidationError('label must be a string.');
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > MAX_SANDBOX_LABEL_LENGTH) {
    throw new SandboxHashValidationError(`label must be at most ${MAX_SANDBOX_LABEL_LENGTH} characters.`);
  }
  if (CONTROL_CHAR_RE.test(trimmed)) {
    throw new SandboxHashValidationError('label contains invalid control characters.');
  }
  return trimmed;
}

/** Returns the Redis hash key holding sandbox fixture allowlist hashes for `userId`. */
export function sandboxHashesKey(userId: string, keyPrefix = 'easyconvert:'): string {
  return `${keyPrefix}sandbox_hashes:{${userId}}`;
}

export interface SandboxHashStoreOptions {
  keyPrefix?: string;
  redisClient?: Redis;
  isolated?: boolean;
}

export class SandboxHashStore {
  private readonly keyPrefix: string;
  private readonly memoryUsers = new Map<string, Map<string, SandboxHashEntry>>();
  private redisClient: Redis | undefined;
  private readonly isolated: boolean;

  constructor(options: SandboxHashStoreOptions = {}) {
    this.keyPrefix = options.keyPrefix ?? 'easyconvert:';
    this.isolated = Boolean(options.isolated);
    if (options.redisClient) {
      this.redisClient = readyGatedRedis(options.redisClient);
    } else if (!this.isolated && hasConfiguredRedisForRole('state')) {
      const client = createConfiguredRedisClientForRole('state', {
        lazyConnect: false,
        maxRetriesPerRequest: 1,
        enableOfflineQueue: false,
      });
      if (typeof client.on === 'function') {
        client.on('error', () => undefined);
      }
      this.redisClient = readyGatedRedis(client);
    }
  }

  private redisKey(userId: string): string {
    return sandboxHashesKey(userId, this.keyPrefix);
  }

  private getOrCreateUserMap(userId: string): Map<string, SandboxHashEntry> {
    let map = this.memoryUsers.get(userId);
    if (!map) {
      if (this.memoryUsers.size >= MAX_IN_MEMORY_SANDBOX_USERS) {
        const oldestKey = this.memoryUsers.keys().next().value;
        if (oldestKey !== undefined) {
          this.memoryUsers.delete(oldestKey);
        }
      }
      map = new Map<string, SandboxHashEntry>();
      this.memoryUsers.set(userId, map);
    }
    return map;
  }

  public clearInMemoryForTest(): void {
    this.memoryUsers.clear();
  }

  public setRedisClient(client?: Redis | null): void {
    this.redisClient = client ? readyGatedRedis(client) : undefined;
  }

  public async deleteAllForUser(userId: string): Promise<void> {
    if (!userId) return;
    if (this.redisClient) {
      try {
        await this.redisClient.del(this.redisKey(userId));
        return;
      } catch (err) {
        if (err instanceof AuthStoreUnavailableError) throw err;
        return failClosed('SandboxHashStore', 'deleteAllForUser', err);
      }
    }
    this.memoryUsers.delete(userId);
  }

  public async listHashes(userId: string): Promise<SandboxHashEntry[]> {
    if (!userId) return [];
    if (this.redisClient) {
      try {
        const raw = await this.redisClient.hgetall(this.redisKey(userId));
        return Object.values(raw)
          .map((json) => JSON.parse(json) as SandboxHashEntry)
          .sort((a, b) => a.createdAt - b.createdAt || a.hash.localeCompare(b.hash));
      } catch (err) {
        if (err instanceof AuthStoreUnavailableError) throw err;
        return failClosed('SandboxHashStore', 'listHashes', err);
      }
    }
    const entries = Array.from(this.memoryUsers.get(userId)?.values() ?? []);
    return entries.sort((a, b) => a.createdAt - b.createdAt || a.hash.localeCompare(b.hash));
  }

  public async registerHash(userId: string, rawHash: unknown, rawLabel?: unknown): Promise<SandboxHashEntry> {
    const normalized = normalizeSandboxHash(rawHash);
    if (!normalized) {
      throw new SandboxHashValidationError('hash must be a valid 32-character MD5 or 64-character SHA-256 hex digest.');
    }
    const label = validateSandboxLabel(rawLabel);
    const entry: SandboxHashEntry = {
      hash: normalized.hash,
      algorithm: normalized.algorithm,
      ...(label !== undefined ? { label } : {}),
      createdAt: Date.now(),
    };

    if (this.redisClient) {
      try {
        const status = await this.redisClient.eval(
          REGISTER_SANDBOX_HASH_LUA,
          1,
          this.redisKey(userId),
          entry.hash,
          String(MAX_SANDBOX_HASHES_PER_ACCOUNT),
          JSON.stringify(entry)
        );
        if (status === 'LIMIT_REACHED') {
          throw new SandboxHashLimitError();
        }
        return entry;
      } catch (err) {
        if (err instanceof SandboxHashLimitError || err instanceof AuthStoreUnavailableError) throw err;
        return failClosed('SandboxHashStore', 'registerHash', err);
      }
    }

    const userMap = this.getOrCreateUserMap(userId);
    if (!userMap.has(entry.hash) && userMap.size >= MAX_SANDBOX_HASHES_PER_ACCOUNT) {
      throw new SandboxHashLimitError();
    }
    userMap.set(entry.hash, entry);
    return entry;
  }

  public async deleteHash(userId: string, rawHash: unknown): Promise<boolean> {
    const normalized = normalizeSandboxHash(rawHash);
    if (!normalized) {
      throw new SandboxHashValidationError('hash must be a valid 32-character MD5 or 64-character SHA-256 hex digest.');
    }
    if (this.redisClient) {
      try {
        const removed = await this.redisClient.hdel(this.redisKey(userId), normalized.hash);
        return removed > 0;
      } catch (err) {
        if (err instanceof AuthStoreUnavailableError) throw err;
        return failClosed('SandboxHashStore', 'deleteHash', err);
      }
    }
    const userMap = this.memoryUsers.get(userId);
    if (!userMap) return false;
    const deleted = userMap.delete(normalized.hash);
    if (userMap.size === 0) {
      this.memoryUsers.delete(userId);
    }
    return deleted;
  }

  public async isHashAllowed(userId: string, md5Hex: string, sha256Hex: string): Promise<boolean> {
    if (!userId) return false;
    const md5Lower = md5Hex.toLowerCase();
    const shaLower = sha256Hex.toLowerCase();
    if (this.redisClient) {
      try {
        const [hasMd5, hasSha] = await this.redisClient.hmget(this.redisKey(userId), md5Lower, shaLower);
        return Boolean(hasMd5 || hasSha);
      } catch (err) {
        if (err instanceof AuthStoreUnavailableError) throw err;
        return failClosed('SandboxHashStore', 'isHashAllowed', err);
      }
    }
    const userMap = this.memoryUsers.get(userId);
    if (!userMap) return false;
    return userMap.has(md5Lower) || userMap.has(shaLower);
  }
}

export const sandboxHashStore = new SandboxHashStore();

/** Computes MD5 and SHA-256 of `buffer` and returns true only when `buffer` fits 5 MiB and matches a registered hash for `userId`. */
export async function isSandboxBufferAllowed(userId: string, buffer: Buffer): Promise<boolean> {
  if (!userId || !Buffer.isBuffer(buffer) || buffer.length > MAX_SANDBOX_FILE_BYTES) {
    return false;
  }
  const md5 = crypto.createHash('md5').update(buffer).digest('hex'); // NOSONAR S4790: sandbox fixture allowlist lookup alongside SHA-256, not a cryptographic security control
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  return sandboxHashStore.isHashAllowed(userId, md5, sha256);
}

/** Rejects oversized or non-allowlisted buffers for sandbox API requests and workers. */
export async function assertSandboxBufferAllowed(userId: string | undefined, buffer: Buffer): Promise<void> {
  if (buffer.length > MAX_SANDBOX_FILE_BYTES) {
    throw new SandboxFileRejectedError(
      `Sandbox files may not exceed ${MAX_SANDBOX_FILE_BYTES} bytes (5 MiB).`,
      413,
      'sandbox_file_too_large'
    );
  }
  if (!userId || !(await isSandboxBufferAllowed(userId, buffer))) {
    throw new SandboxFileRejectedError(
      'Sandbox API keys may only process files whose MD5 or SHA-256 hash is registered via /api/v1/sandbox/hashes.',
      403,
      'sandbox_file_not_allowed'
    );
  }
}

/** Verifies a stored artifact against the owner's sandbox byte cap and hash allowlist. */
export async function assertSandboxStoredObjectAllowed(
  storage: Pick<IStorageBackend, 'getObject'>,
  key: string,
  userId: string | undefined
): Promise<void> {
  const stored = await storage.getObject(key);
  if (!stored) {
    throw new Error(`Input artifact "${key}" not found in storage`);
  }
  try {
    if (stored.size > MAX_SANDBOX_FILE_BYTES) {
      throw new SandboxFileRejectedError(
        `Sandbox files may not exceed ${MAX_SANDBOX_FILE_BYTES} bytes (5 MiB).`,
        413,
        'sandbox_file_too_large'
      );
    }
    const buffer =
      stored.filePath && fs.existsSync(stored.filePath)
        ? fs.readFileSync(stored.filePath)
        : stored.buffer;
    await assertSandboxBufferAllowed(userId, buffer);
  } finally {
    await stored.release?.().catch(() => undefined);
  }
}

/** Verifies imported artifacts for processing/conversion nodes of a sandbox graph before execution. */
export async function enforceSandboxNodeInputs(
  sandbox: boolean | undefined,
  nodeOp: GraphOperation,
  derivedArtifacts: readonly string[] | undefined,
  inputArtifacts: readonly string[],
  storage: Pick<IStorageBackend, 'getObject'>,
  userId: string | undefined
): Promise<void> {
  if (!sandbox) return;
  if (nodeOp === 'capture.website') {
    throw new SandboxFileRejectedError(
      'Sandbox API keys cannot execute "capture.website"; only registered file hashes are permitted.',
      403,
      'sandbox_file_not_allowed'
    );
  }
  if (IMPORT_OPERATIONS.has(nodeOp) || EXPORT_OPERATIONS.has(nodeOp)) {
    return;
  }
  const derivedSet = new Set(derivedArtifacts ?? []);
  for (const artifactKey of inputArtifacts) {
    if (!derivedSet.has(artifactKey)) {
      await assertSandboxStoredObjectAllowed(storage, artifactKey, userId);
    }
  }
}

/** Verifies outputs emitted by an import node of a sandbox graph against 5 MiB and the account hash allowlist. */
export async function enforceSandboxImportOutputs(
  sandbox: boolean | undefined,
  nodeOp: GraphOperation,
  outputKeys: readonly string[],
  storage: Pick<IStorageBackend, 'getObject'>,
  userId: string | undefined
): Promise<void> {
  if (!sandbox || !IMPORT_OPERATIONS.has(nodeOp)) return;
  for (const outKey of outputKeys) {
    await assertSandboxStoredObjectAllowed(storage, outKey, userId);
  }
}

/** Attaches `X-FileFairy-Sandbox: true` when `sandbox` is active. */
export function withSandboxHeader<T extends Response>(response: T, sandbox: boolean | undefined): T {
  if (sandbox) {
    response.headers.set(SANDBOX_RESPONSE_HEADER, 'true');
  }
  return response;
}
