import crypto from 'node:crypto';
import { readConfigVar } from '../config';
import type { Redis } from 'ioredis';
import { redisKeyStore } from './redis-key-store';
import { clearKeysMatching } from '../redis/clear-keys';
import { createLogger } from '../logger';

const log = createLogger('api-keys/webhook-secret-store');

export interface WebhookSecretRecord {
  primary: string;
  previous?: string;
  previousExpiresAt?: number;
  createdAt: number;
  rotatedAt?: number;
}

export interface StoredWebhookSecretRecord {
  primaryEncrypted: string;
  previousEncrypted?: string;
  previousExpiresAt?: number;
  createdAt: number;
  rotatedAt?: number;
}

/** Most endpoint records (rotations with an `endpointId`) one owner may hold; a rotation of an existing one is always allowed. */
export const MAX_ENDPOINT_SECRET_RECORDS_PER_OWNER = 25;
/** How long a record of an endpoint lives after its last rotation. Records of an API key end with the key and have no expiry. */
export const ENDPOINT_SECRET_RECORD_TTL_SECONDS = 90 * 24 * 60 * 60;
const HTTP_CONFLICT = 409;

export interface RotateSecretOptions {
  /**
   * Marks the target as an endpoint: its record expires after ENDPOINT_SECRET_RECORD_TTL_SECONDS, and a new one is refused with
   * WebhookEndpointLimitError while the owner already holds this many.
   */
  endpointLimit?: number;
}

export interface RotateSecretResult {
  newSecret: string;
  expiresAt: number;
  graceSeconds: number;
  previousExpiresAt?: number;
}

const HTTP_BAD_REQUEST = 400;

/** A webhook secret operation named no target (endpoint or API key). There is no shared default target. */
export class WebhookTargetRequiredError extends Error {
  readonly status = HTTP_BAD_REQUEST;

  constructor(message = 'A webhook target id is required: pass endpointId or apiKeyId.') {
    super(message);
    this.name = 'WebhookTargetRequiredError';
  }
}

/** The owner already holds the most endpoint records a rotation may create. */
export class WebhookEndpointLimitError extends Error {
  readonly status = HTTP_CONFLICT;

  constructor(readonly limit: number) {
    super(`At most ${limit} webhook endpoints can hold a signing secret. Rotate an existing endpoint or use an API key id.`);
    this.name = 'WebhookEndpointLimitError';
  }
}

/** The first candidate that is a non-blank string; throws WebhookTargetRequiredError when there is none. */
export function requireWebhookTargetId(...candidates: Array<string | undefined>): string {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate;
  }
  throw new WebhookTargetRequiredError();
}

export interface WebhookSecretStore {
  getSecretRecord(ownerUserId: string, targetId: string): Promise<WebhookSecretRecord | null>;
  setPrimarySecret(ownerUserId: string, targetId: string, secret: string): Promise<void>;
  /**
   * Stores `secret` as the primary secret of the target when it has no record yet, and answers whether it did. A record that
   * exists is never replaced, so a rotation that wrote one in the meantime keeps it.
   */
  seedPrimarySecretIfAbsent(ownerUserId: string, targetId: string, secret: string): Promise<boolean>;
  /** Atomic: concurrent rotations of one target each keep the secret they replace as the previous one in turn. */
  rotateSecret(
    ownerUserId: string,
    targetId: string,
    graceSeconds?: number,
    options?: RotateSecretOptions
  ): Promise<RotateSecretResult>;
  deleteSecretRecord(ownerUserId: string, targetId: string): Promise<boolean>;
  reset(): Promise<void>;
}

const ENCRYPTION_PREFIX = 'enc:wh:v1:';
const ENCRYPTION_PREFIX_V2 = 'enc:wh:v2:';
const GCM_IV_BYTES = 12;
const GCM_AUTH_TAG_BYTES = 16;
let kekWarningEmitted = false;

function hasWebhookEncryptedPrefix(value: string): boolean {
  return value.startsWith(ENCRYPTION_PREFIX) || value.startsWith(ENCRYPTION_PREFIX_V2);
}

export function getWebhookKek(): Buffer {
  const kek = readConfigVar('WEBHOOK_SECRET_KEK');
  if (!kek) {
    if (readConfigVar('NODE_ENV') === 'production') {
      throw new Error(
        '[WebhookSecretStore] FATAL: WEBHOOK_SECRET_KEK environment variable is required in production.'
      );
    }
    if (!kekWarningEmitted) {
      kekWarningEmitted = true;
      log.warn('[WebhookSecretStore] WEBHOOK_SECRET_KEK is not set; using development fallback key.');
    }
    return crypto.createHash('sha256').update('easyconvert-dev-webhook-kek-salt').digest();
  }
  return crypto.createHash('sha256').update(kek).digest();
}

/**
 * Encrypts a webhook secret with AES-256-GCM envelope encryption.
 * When `aad` is provided, binds the ciphertext to the owner+target record key (`enc:wh:v2:`).
 */
export function encryptWebhookSecret(plainSecret: string, aad?: string): string {
  if (hasWebhookEncryptedPrefix(plainSecret)) {
    return plainSecret;
  }
  const key = getWebhookKek();
  const iv = crypto.randomBytes(GCM_IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv, {
    authTagLength: GCM_AUTH_TAG_BYTES,
  });
  if (aad !== undefined) {
    cipher.setAAD(Buffer.from(aad, 'utf8'));
  }
  const encrypted = Buffer.concat([cipher.update(plainSecret, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  const prefix = aad !== undefined ? ENCRYPTION_PREFIX_V2 : ENCRYPTION_PREFIX;

  return `${prefix}${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}

/**
 * Decrypts an AES-256-GCM encrypted webhook secret.
 */
export function decryptWebhookSecret(cipherText: string, aad?: string): string {
  if (!hasWebhookEncryptedPrefix(cipherText)) {
    return cipherText;
  }
  const isV2 = cipherText.startsWith(ENCRYPTION_PREFIX_V2);
  if (isV2 && aad === undefined) {
    throw new Error('[WebhookSecretStore] AAD is required to decrypt enc:wh:v2 payload.');
  }
  const prefixLength = isV2 ? ENCRYPTION_PREFIX_V2.length : ENCRYPTION_PREFIX.length;
  const payload = cipherText.substring(prefixLength);
  const parts = payload.split(':');
  if (parts.length !== 3) {
    throw new Error('[WebhookSecretStore] Malformed encrypted payload structure.');
  }

  const [ivB64, tagB64, encB64] = parts;
  const key = getWebhookKek();
  const iv = Buffer.from(ivB64, 'base64');
  const tag = Buffer.from(tagB64, 'base64');
  const enc = Buffer.from(encB64, 'base64');
  if (iv.length !== GCM_IV_BYTES || tag.length !== GCM_AUTH_TAG_BYTES) {
    throw new Error('[WebhookSecretStore] Invalid AES-GCM IV or authentication tag length.');
  }

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, {
    authTagLength: GCM_AUTH_TAG_BYTES,
  });
  if (isV2 && aad !== undefined) {
    decipher.setAAD(Buffer.from(aad, 'utf8'));
  }
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(enc), decipher.final()]);
  return decrypted.toString('utf8');
}

/**
 * Generates an enterprise-grade random webhook secret prefixed with `whsec_`.
 */
export function generateWebhookSecret(): string {
  return `whsec_${crypto.randomBytes(32).toString('hex')}`;
}

/** The one place a record key is built, so no operation can reach a record without naming its target. */
function buildSecretStorageKey(ownerUserId: string, targetId: string): string {
  return `${secretKeyPrefix(ownerUserId)}${sanitizedTargetId(targetId)}`;
}

/** What every record key of the owner starts with. */
function secretKeyPrefix(ownerUserId: string): string {
  return `webhook:sec:{${ownerUserId.replace(/[{}]/g, '_')}}:`;
}

function sanitizedTargetId(targetId: string): string {
  return requireWebhookTargetId(targetId).replace(/[{}]/g, '_');
}

/** The set of the endpoint targets an owner holds a record for; same `{owner}` tag as the records, so one script reaches both. */
function buildEndpointIndexKey(ownerUserId: string): string {
  return `webhook:sec-endpoints:{${ownerUserId.replace(/[{}]/g, '_')}}`;
}

function clampGraceSeconds(graceSeconds: number): number {
  return Math.max(60, Math.min(graceSeconds, 604800));
}

/**
 * Rotates one record in a single step, so two concurrent rotations never both read the same primary and lose one grace secret.
 * KEYS[1] record, KEYS[2] endpoint index. ARGV: new encrypted primary, now, previous expiry, endpoint flag (1/0), endpoint limit,
 * record TTL seconds, record key prefix (with the owner tag), target id. Answers 0 when a new endpoint record would pass the
 * limit, 1 for a first record, 2 when it replaced one.
 */
export const ROTATE_WEBHOOK_SECRET_LUA = `
local raw = redis.call('GET', KEYS[1])
local existing = nil
if raw then
  local ok, decoded = pcall(cjson.decode, raw)
  if ok and type(decoded) == 'table' and decoded.primaryEncrypted then existing = decoded end
end
local isEndpoint = ARGV[4] == '1'
if isEndpoint and not existing then
  local live = 0
  for _, member in ipairs(redis.call('SMEMBERS', KEYS[2])) do
    if redis.call('EXISTS', ARGV[7] .. member) == 1 then
      live = live + 1
    else
      redis.call('SREM', KEYS[2], member)
    end
  end
  if live >= tonumber(ARGV[5]) then return 0 end
end
local now = tonumber(ARGV[2])
local record = { primaryEncrypted = ARGV[1], createdAt = now, rotatedAt = now }
if existing then
  record.createdAt = existing.createdAt or now
  record.previousEncrypted = existing.primaryEncrypted
  record.previousExpiresAt = tonumber(ARGV[3])
end
redis.call('SET', KEYS[1], cjson.encode(record))
if isEndpoint then
  redis.call('SADD', KEYS[2], ARGV[8])
  redis.call('EXPIRE', KEYS[1], tonumber(ARGV[6]))
  redis.call('EXPIRE', KEYS[2], tonumber(ARGV[6]))
end
if existing then return 2 end
return 1
`;

/**
 * Sets or replaces only the primary encrypted secret atomically, preserving `createdAt`, `rotatedAt`, and any active grace-period
 * `previousEncrypted` / `previousExpiresAt` written by concurrent rotations.
 * KEYS[1] record. ARGV[1] primaryEncrypted, ARGV[2] now.
 */
export const SET_PRIMARY_WEBHOOK_SECRET_LUA = `
local raw = redis.call('GET', KEYS[1])
local now = tonumber(ARGV[2])
local record = { primaryEncrypted = ARGV[1], createdAt = now }
if raw then
  local ok, existing = pcall(cjson.decode, raw)
  if ok and type(existing) == 'table' then
    record.createdAt = existing.createdAt or now
    if existing.rotatedAt ~= nil then record.rotatedAt = existing.rotatedAt end
    if existing.previousEncrypted ~= nil then record.previousEncrypted = existing.previousEncrypted end
    if existing.previousExpiresAt ~= nil then record.previousExpiresAt = existing.previousExpiresAt end
  end
end
local pttl = redis.call('PTTL', KEYS[1])
redis.call('SET', KEYS[1], cjson.encode(record))
if pttl and pttl > 0 then
  redis.call('PEXPIRE', KEYS[1], pttl)
end
return 1
`;

export class InMemoryWebhookSecretStore implements WebhookSecretStore {
  private readonly store = new Map<string, StoredWebhookSecretRecord>();
  /** The record keys of the endpoint targets of each owner (the Redis index set). */
  private readonly endpointIndex = new Map<string, Set<string>>();
  private readonly clock: () => number;

  constructor(options?: { clock?: () => number }) {
    this.clock = options?.clock || (() => Date.now());
  }

  public async getSecretRecord(
    ownerUserId: string,
    targetId: string
  ): Promise<WebhookSecretRecord | null> {
    const key = buildSecretStorageKey(ownerUserId, targetId);
    const stored = this.store.get(key);
    if (!stored) return null;

    const primary = decryptWebhookSecret(stored.primaryEncrypted, key);
    let previous: string | undefined;
    if (stored.previousEncrypted) {
      previous = decryptWebhookSecret(stored.previousEncrypted, key);
    }

    return {
      primary,
      previous,
      previousExpiresAt: stored.previousExpiresAt,
      createdAt: stored.createdAt,
      rotatedAt: stored.rotatedAt,
    };
  }

  public async setPrimarySecret(
    ownerUserId: string,
    targetId: string,
    secret: string
  ): Promise<void> {
    const key = buildSecretStorageKey(ownerUserId, targetId);
    const primaryEncrypted = encryptWebhookSecret(secret, key);
    const existing = this.store.get(key);
    const now = this.clock();

    this.store.set(key, {
      primaryEncrypted,
      ...(existing?.previousEncrypted !== undefined ? { previousEncrypted: existing.previousEncrypted } : {}),
      ...(existing?.previousExpiresAt !== undefined ? { previousExpiresAt: existing.previousExpiresAt } : {}),
      createdAt: existing?.createdAt || now,
      rotatedAt: existing?.rotatedAt,
    });
  }

  public async seedPrimarySecretIfAbsent(ownerUserId: string, targetId: string, secret: string): Promise<boolean> {
    const key = buildSecretStorageKey(ownerUserId, targetId);
    if (this.store.has(key)) return false;
    this.store.set(key, { primaryEncrypted: encryptWebhookSecret(secret, key), createdAt: this.clock() });
    return true;
  }

  public async rotateSecret(
    ownerUserId: string,
    targetId: string,
    graceSeconds: number = 86400,
    options: RotateSecretOptions = {}
  ): Promise<RotateSecretResult> {
    const clampedGrace = clampGraceSeconds(graceSeconds);
    const now = this.clock();
    const expiresAt = now + clampedGrace * 1000;
    const key = buildSecretStorageKey(ownerUserId, targetId);
    const existing = this.store.get(key);
    const indexKey = buildEndpointIndexKey(ownerUserId);
    const isEndpoint = options.endpointLimit !== undefined;
    if (isEndpoint && !existing && (this.endpointIndex.get(indexKey)?.size ?? 0) >= options.endpointLimit!) {
      throw new WebhookEndpointLimitError(options.endpointLimit!);
    }

    const newSecret = generateWebhookSecret();
    const newEncrypted = encryptWebhookSecret(newSecret, key);

    this.store.set(key, {
      primaryEncrypted: newEncrypted,
      previousEncrypted: existing?.primaryEncrypted,
      previousExpiresAt: existing ? expiresAt : undefined,
      createdAt: existing?.createdAt || now,
      rotatedAt: now,
    });
    if (isEndpoint) {
      const members = this.endpointIndex.get(indexKey) ?? new Set<string>();
      members.add(sanitizedTargetId(targetId));
      this.endpointIndex.set(indexKey, members);
    }

    return {
      newSecret,
      expiresAt,
      graceSeconds: clampedGrace,
      previousExpiresAt: existing ? expiresAt : undefined,
    };
  }

  public async deleteSecretRecord(ownerUserId: string, targetId: string): Promise<boolean> {
    const key = buildSecretStorageKey(ownerUserId, targetId);
    this.endpointIndex.get(buildEndpointIndexKey(ownerUserId))?.delete(sanitizedTargetId(targetId));
    return this.store.delete(key);
  }

  public reset(): Promise<void> {
    this.store.clear();
    this.endpointIndex.clear();
    return Promise.resolve();
  }
}

export class RedisWebhookSecretStore implements WebhookSecretStore {
  private readonly redis: Redis;
  private readonly clock: () => number;

  constructor(options: { redisClient: Redis; clock?: () => number }) {
    this.redis = options.redisClient;
    this.clock = options.clock || (() => Date.now());
  }

  public async getSecretRecord(
    ownerUserId: string,
    targetId: string
  ): Promise<WebhookSecretRecord | null> {
    const key = buildSecretStorageKey(ownerUserId, targetId);
    const raw = await this.redis.get(key);
    if (!raw) return null;

    try {
      const stored = JSON.parse(raw) as StoredWebhookSecretRecord;
      const primary = decryptWebhookSecret(stored.primaryEncrypted, key);
      let previous: string | undefined;
      if (stored.previousEncrypted) {
        previous = decryptWebhookSecret(stored.previousEncrypted, key);
      }

      return {
        primary,
        previous,
        previousExpiresAt: stored.previousExpiresAt,
        createdAt: stored.createdAt,
        rotatedAt: stored.rotatedAt,
      };
    } catch {
      return null;
    }
  }

  public async setPrimarySecret(
    ownerUserId: string,
    targetId: string,
    secret: string
  ): Promise<void> {
    const key = buildSecretStorageKey(ownerUserId, targetId);
    const primaryEncrypted = encryptWebhookSecret(secret, key);
    const now = this.clock();
    await this.redis.eval(SET_PRIMARY_WEBHOOK_SECRET_LUA, 1, key, primaryEncrypted, String(now));
  }

  public async seedPrimarySecretIfAbsent(ownerUserId: string, targetId: string, secret: string): Promise<boolean> {
    const key = buildSecretStorageKey(ownerUserId, targetId);
    const record: StoredWebhookSecretRecord = { primaryEncrypted: encryptWebhookSecret(secret, key), createdAt: this.clock() };
    return (await this.redis.set(key, JSON.stringify(record), 'NX')) === 'OK';
  }

  public async rotateSecret(
    ownerUserId: string,
    targetId: string,
    graceSeconds: number = 86400,
    options: RotateSecretOptions = {}
  ): Promise<RotateSecretResult> {
    const clampedGrace = clampGraceSeconds(graceSeconds);
    const now = this.clock();
    const expiresAt = now + clampedGrace * 1000;
    const key = buildSecretStorageKey(ownerUserId, targetId);
    const newSecret = generateWebhookSecret();
    const isEndpoint = options.endpointLimit !== undefined;

    const outcome = Number(
      await this.redis.eval(
        ROTATE_WEBHOOK_SECRET_LUA,
        2,
        key,
        buildEndpointIndexKey(ownerUserId),
        encryptWebhookSecret(newSecret, key),
        String(now),
        String(expiresAt),
        isEndpoint ? '1' : '0',
        String(options.endpointLimit ?? 0),
        String(ENDPOINT_SECRET_RECORD_TTL_SECONDS),
        secretKeyPrefix(ownerUserId),
        sanitizedTargetId(targetId)
      )
    );
    if (outcome === 0) throw new WebhookEndpointLimitError(options.endpointLimit!);

    return {
      newSecret,
      expiresAt,
      graceSeconds: clampedGrace,
      previousExpiresAt: outcome === 2 ? expiresAt : undefined,
    };
  }

  public async deleteSecretRecord(ownerUserId: string, targetId: string): Promise<boolean> {
    const key = buildSecretStorageKey(ownerUserId, targetId);
    await this.redis.srem(buildEndpointIndexKey(ownerUserId), sanitizedTargetId(targetId));
    const count = await this.redis.del(key);
    return count > 0;
  }

  public async reset(): Promise<void> {
    await clearKeysMatching(this.redis, ['webhook:sec:*', 'webhook:sec-endpoints:*']);
  }
}

let activeWebhookSecretStore: WebhookSecretStore | null = null;

export function getWebhookSecretStore(): WebhookSecretStore {
  if (activeWebhookSecretStore) {
    return activeWebhookSecretStore;
  }
  const redisClient = redisKeyStore.getRedisClient();
  if (redisClient) {
    activeWebhookSecretStore = new RedisWebhookSecretStore({ redisClient });
  } else {
    activeWebhookSecretStore = new InMemoryWebhookSecretStore();
  }
  return activeWebhookSecretStore;
}

export function setWebhookSecretStore(store: WebhookSecretStore | null): void {
  activeWebhookSecretStore = store;
}
