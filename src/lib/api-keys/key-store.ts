import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { readConfigVar } from '../config';
import { hmacSha256, sha256 } from '../auth/crypto';
import { redisUserStore } from '../auth/redis-user-store';
import type { User } from '../auth/types';
import {
  ApiKeyLimitError,
  hasGranularApiKeyScope,
  MAX_ACTIVE_API_KEYS,
  type ApiKey,
  type ApiKeyCreateOptions,
  type ApiKeyCreateResult,
  type QuotaUsage,
  type UserConversionFile,
  type UserConversionFileInput,
} from './types';
import { isIpAllowed } from './ip-utils';
import { getAnonymousDailyLimit } from '../plan-limits';
import { dayWindow, quotaAllowanceOf } from './quota-window';
import { globalSharedObjects } from '../storage/shared-store';
import { resolveRetentionPolicy } from '../storage/result-retention';
import { encryptSecret, decryptSecret, reencryptSecretIfNeeded } from './secret-encryption';
import { InvalidWebhookConfigError, resolveEffectiveWebhook } from '../security/ssrf';
import type { ApiKeyRotateOptions, ApiKeyRotateResult, ApiKeyUpdateOptions } from './types';

const MODULE_STORAGE_DIR = path.resolve(process.cwd(), '.easyconvert');

function resolveStorageDir(): string {
  if ('mock' in process.cwd) {
    return path.resolve(process.cwd(), '.easyconvert');
  }
  return MODULE_STORAGE_DIR;
}

export { getAnonymousDailyLimit };

const KEY_HASH_PEPPER_ENV = 'KEY_HASH_PEPPER';
const KEY_HASH_PEPPER_PREVIOUS_ENV = 'KEY_HASH_PEPPER_PREVIOUS';
let pepperWarningEmitted = false;

/**
 * Reads the server-side API key hash pepper at call time. Warns once when it is unset,
 * because unpeppered SHA-256 hashes let anyone holding the key file test guessed keys offline.
 */
function readKeyHashPepper(): string | undefined {
  const pepper = readConfigVar(KEY_HASH_PEPPER_ENV);
  if (pepper) {
    return pepper;
  }
  if (readConfigVar('NODE_ENV') === 'production') {
    throw new Error(
      `[KeyStore] FATAL: ${KEY_HASH_PEPPER_ENV} environment variable is required in production.`
    );
  }
  if (!pepperWarningEmitted) {
    pepperWarningEmitted = true;
    console.warn(
      `[KeyStore] ${KEY_HASH_PEPPER_ENV} is not set; API key hashes use unpeppered SHA-256. Set it to a long random secret.`
    );
  }
  return undefined;
}

/**
 * Hashes an API key secret for storage: HMAC-SHA256(pepper, secret) when a pepper is
 * configured, otherwise the legacy SHA-256(secret).
 */
export function hashApiKeySecret(secret: string): string {
  const pepper = readKeyHashPepper();
  if (pepper) {
    return hmacSha256(pepper, secret);
  }
  return sha256(secret);
}

export interface ApiKeyHashCandidates {
  hashes: string[];
  currentHash: string;
}

export function apiKeyHashCandidates(secret: string): ApiKeyHashCandidates {
  const currentHash = hashApiKeySecret(secret);
  const candidates: string[] = [currentHash];
  const previousPepper = readConfigVar(KEY_HASH_PEPPER_PREVIOUS_ENV);
  if (previousPepper) {
    candidates.push(hmacSha256(previousPepper, secret));
  }
  candidates.push(sha256(secret));
  return { hashes: Array.from(new Set(candidates)), currentHash };
}

/** Compares `candidateHashes` against `storedHash` in constant time per equal-length digest without short-circuiting. */
export function timingSafeHashMatch(candidateHashes: readonly string[], storedHash: string): boolean {
  const storedBuf = Buffer.from(storedHash, 'utf8');
  let matched = false;
  for (const candidate of candidateHashes) {
    const candBuf = Buffer.from(candidate, 'utf8');
    if (candBuf.length === storedBuf.length && crypto.timingSafeEqual(candBuf, storedBuf)) {
      matched = true;
    }
  }
  return matched;
}

export function getUtcDateKey(): string {
  return dayWindow(Date.now()).key;
}

/** The answer of `verifyApiKey`. `serviceUnavailable` means the store could not tell: the caller answers 503, not 401. */
export type ApiKeyVerification = { valid: boolean; key?: ApiKey; user?: User; error?: string; serviceUnavailable?: boolean };

export interface ListApiKeysOptions {
  decryptSecrets?: boolean;
  /** Optional single-key filter for O(1) lookup without scanning or decrypting every key of the account. */
  keyId?: string;
}

export function apiKeySecretAad(userId: string, keyId: string): string {
  return `apikey:${userId}:${keyId}`;
}

export function resolveMaxActiveKeys(options: ApiKeyCreateOptions): number {
  if (options.maxActiveKeys === undefined) return MAX_ACTIVE_API_KEYS;
  if (!Number.isSafeInteger(options.maxActiveKeys) || options.maxActiveKeys < 1) {
    throw new RangeError('maxActiveKeys must be a positive safe integer.');
  }
  return options.maxActiveKeys;
}

export class KeyStore {
  private static readonly MAX_MIRRORED_KEYS = 4096;
  protected static sharedKeys = new Map<string, ApiKey>();
  protected static sharedKeyHashIndex = new Map<string, string>();
  protected static sharedPreviousKeysByHash = new Map<string, string>();
  protected static sharedDailyUsage = new Map<string, number>();
  protected static sharedUserFiles = new Map<string, UserConversionFile>();
  protected static sharedUserFilesByUser = new Map<string, Set<string>>();
  protected static sharedTokenBuckets = new Map<string, { tokens: number; lastRefill: number }>();
  protected static sharedInitialized = false;

  protected readonly keys: Map<string, ApiKey>;
  protected readonly keyHashIndex: Map<string, string>; // current keyHash -> keyId
  protected readonly previousKeysByHash: Map<string, string>; // previousKeyHash -> keyId
  protected readonly dailyUsage: Map<string, number>; // userId:YYYY-MM-DD -> count
  protected readonly userFiles: Map<string, UserConversionFile>; // fileId -> file
  protected readonly userFilesByUser: Map<string, Set<string>>; // userId -> Set<fileId>
  protected readonly tokenBuckets: Map<string, { tokens: number; lastRefill: number }>;
  protected initialized: boolean;
  private readonly storageDir: string;
  private readonly keysFile: string;
  private readonly usageFile: string;
  private readonly filesFile: string;

  constructor(isolated = false) {
    this.storageDir = resolveStorageDir();
    this.keysFile = path.join(this.storageDir, 'api-keys.json');
    this.usageFile = path.join(this.storageDir, 'api-usage.json');
    this.filesFile = path.join(this.storageDir, 'user-files.json');
    if (isolated) {
      this.keys = new Map();
      this.keyHashIndex = new Map();
      this.previousKeysByHash = new Map();
      this.dailyUsage = new Map();
      this.userFiles = new Map();
      this.userFilesByUser = new Map();
      this.tokenBuckets = new Map();
      this.initialized = false;
    } else {
      this.keys = KeyStore.sharedKeys;
      this.keyHashIndex = KeyStore.sharedKeyHashIndex;
      this.previousKeysByHash = KeyStore.sharedPreviousKeysByHash;
      this.dailyUsage = KeyStore.sharedDailyUsage;
      this.userFiles = KeyStore.sharedUserFiles;
      this.userFilesByUser = KeyStore.sharedUserFilesByUser;
      this.tokenBuckets = KeyStore.sharedTokenBuckets;
      this.initialized = KeyStore.sharedInitialized;
    }
  }

  protected indexUserFile(file: UserConversionFile): void {
    const existing = this.userFiles.get(file.id);
    if (existing && existing.userId !== file.userId) {
      this.unindexUserFile(existing.userId, file.id);
    }
    this.userFiles.set(file.id, file);
    let bucket = this.userFilesByUser.get(file.userId);
    if (!bucket) {
      bucket = new Set();
      this.userFilesByUser.set(file.userId, bucket);
    }
    bucket.add(file.id);
  }

  protected unindexUserFile(userId: string, fileId: string): void {
    const bucket = this.userFilesByUser.get(userId);
    if (!bucket) return;
    bucket.delete(fileId);
    if (bucket.size === 0) {
      this.userFilesByUser.delete(userId);
    }
  }

  protected upsertKeyInMemory(key: ApiKey): void {
    const existing = this.keys.get(key.id);
    if (existing) {
      this.keyHashIndex.delete(existing.keyHash);
      if (existing.previousKeyHash) {
        this.previousKeysByHash.delete(existing.previousKeyHash);
        this.keyHashIndex.delete(existing.previousKeyHash);
      }
      this.keys.delete(key.id);
    }
    this.keys.set(key.id, key);
    this.keyHashIndex.set(key.keyHash, key.id);
    if (key.previousKeyHash) {
      this.previousKeysByHash.set(key.previousKeyHash, key.id);
    }
    if (!this.mirrorsToDisk()) {
      while (this.keys.size > KeyStore.MAX_MIRRORED_KEYS) {
        const oldestId = this.keys.keys().next().value;
        if (oldestId === undefined) break;
        const oldest = this.keys.get(oldestId);
        this.keys.delete(oldestId);
        if (oldest) {
          this.keyHashIndex.delete(oldest.keyHash);
          if (oldest.previousKeyHash) {
            this.previousKeysByHash.delete(oldest.previousKeyHash);
            this.keyHashIndex.delete(oldest.previousKeyHash);
          }
        }
      }
    }
  }

  protected reloadKeysFromDisk(): void {
    if (!fs.existsSync(this.keysFile)) return;
    const list: ApiKey[] = JSON.parse(fs.readFileSync(this.keysFile, 'utf-8'));
    for (const k of list) {
      this.upsertKeyInMemory(k);
    }
  }

  /**
   * Whether keys, usage and file records are mirrored to the JSON files of `.easyconvert` (read at start, written on every
   * change). A store that keeps them in a shared service answers false: a file on one host would outlive a key deleted there.
   */
  protected mirrorsToDisk(): boolean {
    return true;
  }

  protected ensureInitialized() {
    if (this.initialized) return;
    this.initialized = true;
    if (this.keys === KeyStore.sharedKeys) {
      KeyStore.sharedInitialized = true;
    }
    if (!this.mirrorsToDisk()) return;

    try {
      this.reloadKeysFromDisk();

      if (fs.existsSync(this.usageFile)) {
        const usageObj: Record<string, number> = JSON.parse(fs.readFileSync(this.usageFile, 'utf-8'));
        for (const [key, val] of Object.entries(usageObj)) {
          this.dailyUsage.set(key, val);
        }
      }

      if (fs.existsSync(this.filesFile)) {
        const filesList: UserConversionFile[] = JSON.parse(fs.readFileSync(this.filesFile, 'utf-8'));
        for (const f of filesList) {
          this.indexUserFile(f);
        }
      }
    } catch {}
  }

  protected persist() {
    this.ensureInitialized();
    if (!this.mirrorsToDisk()) return;
    try {
      if (!fs.existsSync(this.storageDir)) {
        fs.mkdirSync(this.storageDir, { recursive: true });
      }

      fs.writeFileSync(this.keysFile, JSON.stringify(Array.from(this.keys.values()), null, 2), 'utf-8');

      const usageObj: Record<string, number> = {};
      for (const [key, val] of this.dailyUsage.entries()) {
        usageObj[key] = val;
      }
      fs.writeFileSync(this.usageFile, JSON.stringify(usageObj, null, 2), 'utf-8');

      fs.writeFileSync(this.filesFile, JSON.stringify(Array.from(this.userFiles.values()), null, 2), 'utf-8');
    } catch {}
  }

  protected countActiveKeysInMemory(userId: string): number {
    let active = 0;
    for (const key of this.keys.values()) {
      if (key.userId === userId && key.status === 'active') {
        active++;
      }
    }
    return active;
  }

  protected buildApiKeyRecord(
    userId: string,
    name: string,
    options: ApiKeyCreateOptions = {}
  ): { storedKey: ApiKey; result: ApiKeyCreateResult } {
    const rawRandom = crypto.randomBytes(24).toString('hex');
    const isSandbox = Boolean(options.sandbox);
    const secretKey = `${isSandbox ? 'ff_sandbox_' : 'ec_live_'}${rawRandom}`;
    const keyHash = hashApiKeySecret(secretKey);
    const prefix = `${secretKey.substring(0, isSandbox ? 15 : 12)}...`;

    const keyId = crypto.randomUUID();
    const resolvedScopeVersion =
      options.scopeVersion ?? (hasGranularApiKeyScope(options.scopes) ? 2 : undefined);
    const storedKey: ApiKey = {
      id: keyId,
      userId,
      name: name.trim() || 'Default API Key',
      prefix,
      keyHash,
      createdAt: Date.now(),
      expiresAt: options.expiresAt,
      status: 'active',
      allowedIps: options.allowedIps,
      webhookUrl: options.webhookUrl,
      webhookSecret: encryptSecret(options.webhookSecret, apiKeySecretAad(userId, keyId)),
      scopes: options.scopes,
      ...(resolvedScopeVersion !== undefined ? { scopeVersion: resolvedScopeVersion } : {}),
      acceptedTermsVersion: options.acceptedTermsVersion,
      ...(isSandbox ? { sandbox: true } : {}),
    };

    return {
      storedKey,
      result: {
        key: {
          ...storedKey,
          webhookSecret: options.webhookSecret,
        },
        secretKey,
      },
    };
  }

  public async generateApiKey(
    userId: string,
    name: string,
    options: ApiKeyCreateOptions = {}
  ): Promise<ApiKeyCreateResult> {
    this.ensureInitialized();
    const maxActiveKeys = resolveMaxActiveKeys(options);
    if (this.countActiveKeysInMemory(userId) >= maxActiveKeys) {
      throw new ApiKeyLimitError(maxActiveKeys);
    }

    const { storedKey, result } = this.buildApiKeyRecord(userId, name, options);
    this.upsertKeyInMemory(storedKey);
    this.persist();

    return result;
  }

  private lookupKeyId(candidateHashes: readonly string[]): string | undefined {
    for (const keyHash of candidateHashes) {
      const keyId = this.keyHashIndex.get(keyHash) ?? this.previousKeysByHash.get(keyHash);
      if (keyId) {
        return keyId;
      }
    }
    return undefined;
  }

  private findOrReloadKeyId(candidateHashes: readonly string[]): string | undefined {
    let keyId = this.lookupKeyId(candidateHashes);
    if (!keyId && this.mirrorsToDisk() && fs.existsSync(this.keysFile)) {
      try {
        this.reloadKeysFromDisk();
        keyId = this.lookupKeyId(candidateHashes);
      } catch {}
    }
    return keyId;
  }

  protected reencryptWebhookSecret(key: ApiKey): boolean {
    if (!key.webhookSecret) {
      return false;
    }
    const { cipherText, reencrypted } = reencryptSecretIfNeeded(
      key.webhookSecret,
      apiKeySecretAad(key.userId, key.id)
    );
    if (reencrypted) {
      key.webhookSecret = cipherText;
      return true;
    }
    return false;
  }

  protected migrateKeyHash(key: ApiKey, currentHash: string): boolean {
    const secretMigrated = this.reencryptWebhookSecret(key);
    if (key.keyHash === currentHash) {
      return secretMigrated;
    }
    if (key.keyHash !== key.previousKeyHash) {
      this.keyHashIndex.delete(key.keyHash);
    }
    key.keyHash = currentHash;
    this.keyHashIndex.set(currentHash, key.id);
    return true;
  }

  protected migratePreviousKeyHash(key: ApiKey, currentHash: string): boolean {
    const secretMigrated = this.reencryptWebhookSecret(key);
    if (!key.previousKeyHash || key.previousKeyHash === currentHash) {
      return secretMigrated;
    }
    this.previousKeysByHash.delete(key.previousKeyHash);
    if (key.previousKeyHash !== key.keyHash) {
      this.keyHashIndex.delete(key.previousKeyHash);
    }
    key.previousKeyHash = currentHash;
    this.previousKeysByHash.set(currentHash, key.id);
    return true;
  }

  private validateKeyConstraints(key: ApiKey, clientIp?: string): string | null {
    if (key.status !== 'active') {
      return 'API key has been revoked';
    }
    if (key.expiresAt && Date.now() > key.expiresAt) {
      return 'API key has expired';
    }
    if (key.allowedIps && key.allowedIps.length > 0 && clientIp && !isIpAllowed(clientIp, key.allowedIps)) {
      return 'Client IP address is not permitted by API key IP whitelist';
    }
    return null;
  }

  public async verifyApiKey(
    secretKey: string,
    clientIp?: string
  ): Promise<ApiKeyVerification> {
    this.ensureInitialized();

    if (!secretKey || typeof secretKey !== 'string') {
      return { valid: false, error: 'Missing or invalid API key' };
    }

    const candidates = apiKeyHashCandidates(secretKey.trim());
    const keyId = this.findOrReloadKeyId(candidates.hashes);
    if (!keyId) {
      return { valid: false, error: 'Invalid or non-existent API key' };
    }

    const key = this.keys.get(keyId);
    if (!key) {
      return { valid: false, error: 'Invalid or non-existent API key' };
    }

    const matchedCurrentKey = timingSafeHashMatch(candidates.hashes, key.keyHash);
    const matchedPreviousKey =
      !matchedCurrentKey && Boolean(key.previousKeyHash && timingSafeHashMatch(candidates.hashes, key.previousKeyHash));
    if (!matchedCurrentKey && !matchedPreviousKey) {
      return { valid: false, error: 'Invalid or non-existent API key' };
    }
    if (matchedPreviousKey) {
      if (key.graceExpiresAt && Date.now() > key.graceExpiresAt) {
        return { valid: false, error: 'Previous API key has expired following key rotation' };
      }
    }

    const constraintError = this.validateKeyConstraints(key, clientIp);
    if (constraintError) {
      return { valid: false, error: constraintError };
    }

    const userRecord = await redisUserStore.findById(key.userId);
    if (!userRecord) {
      return { valid: false, error: 'User associated with API key not found' };
    }

    if (matchedPreviousKey) {
      this.migratePreviousKeyHash(key, candidates.currentHash);
    } else {
      this.migrateKeyHash(key, candidates.currentHash);
    }
    key.lastUsedAt = Date.now();
    this.persist();

    const decryptedKey: ApiKey = {
      ...key,
      webhookSecret: decryptSecret(key.webhookSecret, apiKeySecretAad(key.userId, key.id)),
    };

    return {
      valid: true,
      key: decryptedKey,
      user: redisUserStore.sanitizeUser(userRecord),
    };
  }

  protected resolveListedWebhookSecret(key: ApiKey, shouldDecrypt: boolean): string | undefined {
    if (shouldDecrypt) {
      return decryptSecret(key.webhookSecret, apiKeySecretAad(key.userId, key.id));
    }
    return key.webhookSecret ? '[redacted]' : undefined;
  }

  public async listApiKeys(userId: string, options?: ListApiKeysOptions): Promise<ApiKey[]> {
    this.ensureInitialized();
    const shouldDecrypt = options?.decryptSecrets !== false;
    if (options?.keyId !== undefined) {
      const key = this.keys.get(options.keyId);
      if (!key || key.userId !== userId) return [];
      return [
        {
          ...key,
          webhookSecret: this.resolveListedWebhookSecret(key, shouldDecrypt),
        },
      ];
    }
    const result: ApiKey[] = [];
    for (const key of this.keys.values()) {
      if (key.userId === userId) {
        result.push({
          ...key,
          webhookSecret: this.resolveListedWebhookSecret(key, shouldDecrypt),
        });
      }
    }
    return result.sort((a, b) => b.createdAt - a.createdAt);
  }

  /** O(1) single-key lookup scoped to `userId`; delegates to `listApiKeys(..., { keyId })` so single-key callers avoid listing or decrypting sibling keys. */
  public async findApiKeyById(
    userId: string,
    keyId: string,
    options?: Pick<ListApiKeysOptions, 'decryptSecrets'>
  ): Promise<ApiKey | undefined> {
    const [found] = await this.listApiKeys(userId, { ...options, keyId });
    return found;
  }

  /** Computes the rotated key candidate without mutating local maps so Redis CAS can commit first. */
  protected prepareApiKeyRotation(
    userId: string,
    keyId: string,
    options: ApiKeyRotateOptions = {}
  ): {
    nextKey: ApiKey;
    plainKey: ApiKey;
    newSecretKey: string;
    graceExpiresAt: number;
    expectedKeyHash: string;
    outgoingPreviousHash?: string;
    expectedVersion: number;
    nextVersion: number;
  } | null {
    this.ensureInitialized();
    const current = this.keys.get(keyId);
    if (!current || current.userId !== userId || current.status !== 'active') {
      return null;
    }

    const key: ApiKey = { ...current };
    const plainWebhookSecret = key.webhookSecret
      ? reencryptSecretIfNeeded(key.webhookSecret, apiKeySecretAad(key.userId, key.id))
      : { plainText: undefined, cipherText: undefined, reencrypted: false };
    if (plainWebhookSecret.reencrypted) {
      key.webhookSecret = plainWebhookSecret.cipherText;
    }

    const rawRandom = crypto.randomBytes(24).toString('hex');
    const isSandbox = Boolean(key.sandbox);
    const newSecretKey = `${isSandbox ? 'ff_sandbox_' : 'ec_live_'}${rawRandom}`;
    const newKeyHash = hashApiKeySecret(newSecretKey);
    const prefix = `${newSecretKey.substring(0, isSandbox ? 15 : 12)}...`;

    const gracePeriodSeconds = Math.max(0, Math.min(options.gracePeriodSeconds ?? 3600, 7 * 24 * 3600));
    const graceExpiresAt = Date.now() + gracePeriodSeconds * 1000;

    const expectedKeyHash = key.keyHash;
    const outgoingPreviousHash = key.previousKeyHash;
    const expectedVersion = key.version ?? 0;
    const nextVersion = expectedVersion + 1;

    key.previousKeyHash = expectedKeyHash;
    key.graceExpiresAt = graceExpiresAt;
    key.keyHash = newKeyHash;
    key.prefix = prefix;
    key.version = nextVersion;

    return {
      nextKey: key,
      plainKey: {
        ...key,
        webhookSecret: plainWebhookSecret.plainText,
      },
      newSecretKey,
      graceExpiresAt,
      expectedKeyHash,
      outgoingPreviousHash,
      expectedVersion,
      nextVersion,
    };
  }

  /** Computes the updated key candidate without mutating local maps so Redis CAS can commit first. */
  protected prepareApiKeyUpdate(
    userId: string,
    keyId: string,
    updates: ApiKeyUpdateOptions
  ): {
    nextKey: ApiKey;
    plainKey: ApiKey;
    expectedKeyHash: string;
    expectedVersion: number;
    nextVersion: number;
  } | null {
    this.ensureInitialized();
    const current = this.keys.get(keyId);
    if (!current || current.userId !== userId || current.status !== 'active') {
      return null;
    }

    const key: ApiKey = { ...current };
    const nextWebhookUrl = updates.webhookUrl !== undefined ? updates.webhookUrl.trim() : undefined;
    const nextWebhookSecret = updates.webhookSecret !== undefined ? updates.webhookSecret.trim() : undefined;

    const aad = apiKeySecretAad(key.userId, key.id);
    if (nextWebhookUrl !== undefined || nextWebhookSecret !== undefined) {
      const effectiveUrl = nextWebhookUrl !== undefined ? (nextWebhookUrl || undefined) : key.webhookUrl;
      const effectiveSecret =
        nextWebhookSecret !== undefined
          ? (nextWebhookSecret || undefined)
          : decryptSecret(key.webhookSecret, aad);
      const resolved = resolveEffectiveWebhook(undefined, undefined, effectiveUrl, effectiveSecret);
      if (resolved.error) {
        throw new InvalidWebhookConfigError(resolved.error);
      }
    }

    if (updates.name !== undefined) {
      key.name = updates.name.trim() || key.name;
    }
    if (updates.allowedIps !== undefined) {
      key.allowedIps = updates.allowedIps;
    }
    if (nextWebhookUrl !== undefined) {
      key.webhookUrl = nextWebhookUrl || undefined;
    }
    if (nextWebhookSecret !== undefined) {
      key.webhookSecret = nextWebhookSecret ? encryptSecret(nextWebhookSecret, aad) : undefined;
    } else {
      this.reencryptWebhookSecret(key);
    }
    if (updates.scopes !== undefined) {
      key.scopes = updates.scopes;
      key.scopeVersion = updates.scopeVersion ?? 2;
    } else if (updates.scopeVersion !== undefined) {
      key.scopeVersion = updates.scopeVersion;
    }
    if (updates.expiresAt !== undefined) {
      key.expiresAt = updates.expiresAt;
    }

    const expectedVersion = current.version ?? 0;
    const nextVersion = expectedVersion + 1;
    key.version = nextVersion;

    return {
      nextKey: key,
      plainKey: {
        ...key,
        webhookSecret: decryptSecret(key.webhookSecret, aad),
      },
      expectedKeyHash: current.keyHash,
      expectedVersion,
      nextVersion,
    };
  }

  /** Applies an already-accepted API key snapshot into the local in-memory indices and persists. */
  protected commitApiKeyInMemory(nextKey: ApiKey, outgoingPreviousHash?: string): void {
    const existing = this.keys.get(nextKey.id);
    if (outgoingPreviousHash) {
      this.previousKeysByHash.delete(outgoingPreviousHash);
      if (outgoingPreviousHash !== nextKey.previousKeyHash && outgoingPreviousHash !== nextKey.keyHash) {
        this.keyHashIndex.delete(outgoingPreviousHash);
      }
    }
    if (existing) {
      if (existing.keyHash !== nextKey.keyHash) {
        this.keyHashIndex.delete(existing.keyHash);
      }
      if (existing.previousKeyHash && existing.previousKeyHash !== nextKey.previousKeyHash) {
        this.previousKeysByHash.delete(existing.previousKeyHash);
        if (existing.previousKeyHash !== nextKey.keyHash) {
          this.keyHashIndex.delete(existing.previousKeyHash);
        }
      }
    }
    this.keys.set(nextKey.id, nextKey);
    this.keyHashIndex.set(nextKey.keyHash, nextKey.id);
    if (nextKey.previousKeyHash) {
      this.previousKeysByHash.set(nextKey.previousKeyHash, nextKey.id);
    }
    this.persist();
  }

  public async rotateApiKey(
    userId: string,
    keyId: string,
    options: ApiKeyRotateOptions = {}
  ): Promise<ApiKeyRotateResult | null> {
    const prepared = this.prepareApiKeyRotation(userId, keyId, options);
    if (!prepared) return null;
    this.commitApiKeyInMemory(prepared.nextKey, prepared.outgoingPreviousHash);
    return {
      key: prepared.plainKey,
      newSecretKey: prepared.newSecretKey,
      graceExpiresAt: prepared.graceExpiresAt,
    };
  }

  public async updateApiKey(
    userId: string,
    keyId: string,
    updates: ApiKeyUpdateOptions
  ): Promise<ApiKey | null> {
    const prepared = this.prepareApiKeyUpdate(userId, keyId, updates);
    if (!prepared) return null;
    this.commitApiKeyInMemory(prepared.nextKey);
    return prepared.plainKey;
  }

  public async deleteApiKey(userId: string, keyId: string): Promise<boolean> {
    this.ensureInitialized();
    const key = this.keys.get(keyId);
    if (!key || key.userId !== userId) {
      return false;
    }
    this.keys.delete(keyId);
    this.keyHashIndex.delete(key.keyHash);
    if (key.previousKeyHash) {
      this.previousKeysByHash.delete(key.previousKeyHash);
      this.keyHashIndex.delete(key.previousKeyHash);
    }
    this.tokenBuckets.delete(`apikey:${keyId}`);
    this.persist();
    return true;
  }

  public markKeyExpiryNotified(keyId: string, timestamp: number): void {
    this.ensureInitialized();
    const k = this.keys.get(keyId);
    if (k) {
      k.lastExpiryNotifiedAt = timestamp;
      this.persist();
    }
  }

  public async getQuotaUsage(userId: string): Promise<QuotaUsage> {
    this.ensureInitialized();

    const { window, limit, subscribed } = await quotaAllowanceOf(userId);
    const used = this.dailyUsage.get(`${userId}:${window.key}`) || 0;
    return { tier: subscribed ? 'paid' : 'free', period: window.period, dailyLimit: limit, usedToday: used, remaining: Math.max(0, limit - used), resetAt: window.endsAt, packageCredits: 0, promoCredits: 0 };
  }

  public async recordUsage(userId: string, units: number = 1): Promise<{ allowed: boolean; remaining: number }> {
    this.ensureInitialized();

    const { window, limit: dailyLimit } = await quotaAllowanceOf(userId);
    const dateKey = `${userId}:${window.key}`;
    const currentUsed = this.dailyUsage.get(dateKey) ?? 0;

    if (units <= 0) {
      return {
        allowed: dailyLimit - currentUsed > 0,
        remaining: Math.max(0, dailyLimit - currentUsed),
      };
    }

    if (currentUsed + units > dailyLimit) {
      return {
        allowed: false,
        remaining: Math.max(0, dailyLimit - currentUsed),
      };
    }

    const newUsed = currentUsed + units;
    this.dailyUsage.set(dateKey, newUsed);
    this.persist();

    return {
      allowed: true,
      remaining: Math.max(0, dailyLimit - newUsed),
    };
  }

  public async recordUserFile(data: UserConversionFileInput): Promise<UserConversionFile> {
    this.ensureInitialized();

    const now = Date.now();
    let downloadUrl = data.downloadUrl;
    let storageKey = data.storageKey;
    if (downloadUrl?.startsWith('data:')) {
      storageKey = `conversions/${data.userId}/${Date.now()}_${crypto.randomBytes(6).toString('hex')}_${encodeURIComponent(data.fileName)}`;
      try {
        const matches = /^data:([^;]+);base64,(.*)$/.exec(downloadUrl);
        if (matches) {
          const mimeType = matches[1];
          const buf = Buffer.from(matches[2], 'base64');
          globalSharedObjects.set(storageKey, {
            key: storageKey,
            filename: data.fileName,
            mimeType,
            buffer: buf,
            size: buf.length,
            etag: `"${crypto.createHash('sha256').update(buf).digest('hex')}"`,
            uploadedAt: now,
            expiresAt: now + 3600 * 1000,
          });
          downloadUrl = `/api/storage/file/${encodeURIComponent(storageKey)}`;
        }
      } catch {
        downloadUrl = `/api/storage/file/${encodeURIComponent(storageKey)}`;
      }
    }

    const file: UserConversionFile = {
      id: data.id ?? crypto.randomUUID(),
      userId: data.userId,
      fileName: data.fileName,
      fromFormat: data.fromFormat,
      toFormat: data.toFormat,
      size: data.size,
      downloadUrl,
      storageKey,
      graphId: data.graphId,
      createdAt: now,
      expiresAt: now + (data.ttlMs ?? resolveRetentionPolicy().undeliveredTtlMs),
    };

    this.indexUserFile(file);
    this.persist();
    return file;
  }

  public async listUserFiles(userId: string, options?: { limit?: number; offset?: number }): Promise<UserConversionFile[]> {
    this.ensureInitialized();
    const now = Date.now();
    const result: UserConversionFile[] = [];
    let pruned = false;

    const indexedIds = this.userFilesByUser.get(userId);
    if (indexedIds) {
      for (const id of [...indexedIds]) {
        const file = this.userFiles.get(id);
        if (!file || file.userId !== userId) {
          this.unindexUserFile(userId, id);
          continue;
        }
        if (file.expiresAt < now) {
          this.userFiles.delete(id);
          this.unindexUserFile(userId, id);
          pruned = true;
        } else {
          result.push(file);
        }
      }
    }

    if (pruned) {
      this.persist();
    }

    result.sort((a, b) => b.createdAt - a.createdAt);
    const offset = options?.offset !== undefined ? Math.max(0, Math.floor(options.offset)) : 0;
    if (options?.limit !== undefined) {
      const limit = Math.max(0, Math.floor(options.limit));
      return result.slice(offset, offset + limit);
    }
    return offset > 0 ? result.slice(offset) : result;
  }

  /** The record of the file `fileId` when it is `userId`'s own, else undefined. */
  public async findUserFile(userId: string, fileId: string): Promise<UserConversionFile | undefined> {
    this.ensureInitialized();
    const file = this.userFiles.get(fileId);
    return file?.userId === userId ? file : undefined;
  }

  public async deleteUserFile(userId: string, fileId: string): Promise<boolean> {
    this.ensureInitialized();
    const file = this.userFiles.get(fileId);
    if (file?.userId !== userId) {
      return false;
    }
    this.userFiles.delete(fileId);
    this.unindexUserFile(userId, fileId);
    this.persist();
    return true;
  }

  /** Removes the daily conversion counts and file listings of `userId` kept in this process, and answers how many it removed. */
  public async forgetUsage(userId: string): Promise<number> {
    this.ensureInitialized();
    const owned = [...this.dailyUsage.keys()].filter((dateKey) => dateKey.startsWith(`${userId}:`));
    owned.forEach((dateKey) => this.dailyUsage.delete(dateKey));
    const indexedIds = this.userFilesByUser.get(userId);
    let removedFiles = 0;
    if (indexedIds) {
      for (const id of indexedIds) {
        const file = this.userFiles.get(id);
        if (file?.storageKey) globalSharedObjects.delete(file.storageKey);
        if (this.userFiles.delete(id)) removedFiles += 1;
      }
      this.userFilesByUser.delete(userId);
    }
    const removed = owned.length + removedFiles;
    if (removed > 0) this.persist();
    return removed;
  }

  public resetStore() {
    this.keys.clear();
    this.keyHashIndex.clear();
    this.previousKeysByHash.clear();
    this.dailyUsage.clear();
    this.userFiles.clear();
    this.userFilesByUser.clear();
    this.tokenBuckets.clear();
    this.initialized = true;
    if (this.keys === KeyStore.sharedKeys) {
      KeyStore.sharedInitialized = true;
    }

    try {
      if (fs.existsSync(this.keysFile)) fs.unlinkSync(this.keysFile);
      if (fs.existsSync(this.usageFile)) fs.unlinkSync(this.usageFile);
      if (fs.existsSync(this.filesFile)) fs.unlinkSync(this.filesFile);
    } catch {}
  }
}

export const keyStore = new KeyStore();
