import type Redis from 'ioredis';
import type { UserConversionFile } from './types';

/**
 * The history of the files a user converted, kept in Redis next to the other account data (`RedisKeyStore`): the records of one
 * user are one JSON value each, `user_file:{<userId>}:<fileId>`, that expires with the retention of the result, and a sorted set
 * `user_files:{<userId>}` of their ids scored by the time they expire. Every key carries the `{<userId>}` tag, so one script
 * stays in one cluster slot and `erase-account` finds them as it finds the rest of the account's keys.
 */

/** Most records a user keeps; the one that expires first goes when a new one would pass it. */
export const MAX_FILE_HISTORY_PER_USER = 500;

export interface UserFileListOptions {
  limit?: number;
  offset?: number;
}

/**
 * Stores a record, drops the records that expired and those beyond the cap, updates the createdAt index, and keeps both
 * sets at least as long as this record.
 * KEYS[1]: expiry index set  KEYS[2]: the record  KEYS[3]: createdAt index set
 * ARGV: id, JSON, ttl ms, expiry time ms, now ms, cap, key prefix of the user's records, createdAt ms.
 */
const RECORD_FILE_LUA_SCRIPT = `
redis.call('SET', KEYS[2], ARGV[2], 'PX', ARGV[3])
redis.call('ZADD', KEYS[1], ARGV[4], ARGV[1])
redis.call('ZADD', KEYS[3], ARGV[8], ARGV[1])
local expired = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', '(' .. ARGV[5])
if #expired > 0 then
  redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', '(' .. ARGV[5])
  for _, id in ipairs(expired) do
    redis.call('ZREM', KEYS[3], id)
  end
end
local over = redis.call('ZCARD', KEYS[1]) - tonumber(ARGV[6])
if over > 0 then
  for _, id in ipairs(redis.call('ZRANGE', KEYS[1], 0, over - 1)) do
    redis.call('DEL', ARGV[7] .. id)
    redis.call('ZREM', KEYS[3], id)
  end
  redis.call('ZREMRANGEBYRANK', KEYS[1], 0, over - 1)
end
if redis.call('PTTL', KEYS[1]) < tonumber(ARGV[3]) then
  redis.call('PEXPIRE', KEYS[1], ARGV[3])
end
if redis.call('PTTL', KEYS[3]) < tonumber(ARGV[3]) then
  redis.call('PEXPIRE', KEYS[3], ARGV[3])
end
return 1
`;

/** Removes a record and its id from both sets, and answers how many records it removed. KEYS[1]: expiry set  KEYS[2]: record  KEYS[3]: createdAt set  ARGV[1]: id. */
const REMOVE_FILE_LUA_SCRIPT = `
local removed = redis.call('DEL', KEYS[2])
redis.call('ZREM', KEYS[1], ARGV[1])
redis.call('ZREM', KEYS[3], ARGV[1])
return removed
`;

function parseRecord(raw: string | null): UserConversionFile | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as UserConversionFile;
    return typeof parsed?.id === 'string' && typeof parsed.userId === 'string' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export class RedisUserFileHistory {
  constructor(
    private readonly redis: Redis,
    private readonly keyPrefix: string,
    private readonly cap: number = MAX_FILE_HISTORY_PER_USER
  ) {}

  private indexKey(userId: string): string {
    return `${this.keyPrefix}user_files:{${userId}}`;
  }

  private createdIndexKey(userId: string): string {
    return `${this.keyPrefix}user_files_created:{${userId}}`;
  }

  private recordKeyPrefix(userId: string): string {
    return `${this.keyPrefix}user_file:{${userId}}:`;
  }

  /** Keeps `file` until it expires. Recording the same id again replaces the record. */
  async record(file: UserConversionFile, now: number = Date.now()): Promise<void> {
    // PX and PEXPIRE take whole milliseconds; a fractional retention would make Redis refuse the write.
    const ttlMs = Math.max(1, Math.ceil(file.expiresAt - now));
    await this.redis.eval(
      RECORD_FILE_LUA_SCRIPT,
      3,
      this.indexKey(file.userId),
      this.recordKeyPrefix(file.userId) + file.id,
      this.createdIndexKey(file.userId),
      file.id,
      JSON.stringify(file),
      String(ttlMs),
      String(Math.ceil(file.expiresAt)),
      String(now),
      String(this.cap),
      this.recordKeyPrefix(file.userId),
      String(Math.floor(file.createdAt))
    );
  }

  private async listFromCreatedIndex(
    userId: string,
    now: number,
    limit: number,
    offset: number
  ): Promise<UserConversionFile[] | null> {
    const createdIndex = this.createdIndexKey(userId);
    const expiryIndex = this.indexKey(userId);
    const [totalIndexed, unexpiredCount] = await Promise.all([
      this.redis.zcard(createdIndex),
      this.redis.zcount(expiryIndex, now, '+inf'),
    ]);
    // Fall back to the expiry index if the createdAt index has not been populated yet or is missing legacy records.
    if (totalIndexed === 0 || totalIndexed < unexpiredCount) return null;

    const prefix = this.recordKeyPrefix(userId);
    const files: UserConversionFile[] = [];
    const gone: string[] = [];
    const wantedTotal = offset + limit;
    const chunkSize = Math.min(this.cap, Math.max(wantedTotal, 32));
    let rank = 0;

    while (files.length < wantedTotal && rank < totalIndexed) {
      const ids = await this.redis.zrevrange(createdIndex, rank, rank + chunkSize - 1);
      if (ids.length === 0) break;
      rank += ids.length;
      const raws = await this.redis.mget(ids.map((id) => prefix + id));
      for (let i = 0; i < ids.length; i++) {
        const file = parseRecord(raws[i]);
        if (file?.userId === userId && file.expiresAt >= now) {
          files.push(file);
        } else {
          gone.push(ids[i]);
        }
      }
      if (ids.length < chunkSize) break;
    }

    if (gone.length > 0) {
      await Promise.all([
        this.redis.zrem(expiryIndex, ...gone).catch(() => undefined),
        this.redis.zrem(createdIndex, ...gone).catch(() => undefined),
      ]);
    }
    files.sort((a, b) => b.createdAt - a.createdAt);
    return files.slice(offset, offset + limit);
  }

  /** The unexpired records of `userId`, newest first, optionally paginated by `limit` and `offset`. */
  async list(userId: string, now: number = Date.now(), options?: UserFileListOptions): Promise<UserConversionFile[]> {
    const limit = options?.limit !== undefined ? Math.max(0, Math.min(this.cap, Math.floor(options.limit))) : undefined;
    const offset = options?.offset !== undefined ? Math.max(0, Math.floor(options.offset)) : 0;
    if (limit === 0) return [];

    if (limit !== undefined) {
      const indexed = await this.listFromCreatedIndex(userId, now, limit, offset);
      if (indexed !== null) return indexed;
    }

    const index = this.indexKey(userId);
    const createdIndex = this.createdIndexKey(userId);
    const ids = await this.redis.zrangebyscore(index, now, '+inf');
    if (ids.length === 0) return [];
    const prefix = this.recordKeyPrefix(userId);
    const raws = await this.redis.mget(ids.map((id) => prefix + id));
    const files: UserConversionFile[] = [];
    const gone: string[] = [];
    raws.forEach((raw, position) => {
      const file = parseRecord(raw);
      if (file?.userId === userId && file.expiresAt >= now) files.push(file);
      else gone.push(ids[position]);
    });
    // An id whose record is gone (it expired before the set did, or was removed by another process) leaves both sets.
    if (gone.length > 0) {
      await Promise.all([
        this.redis.zrem(index, ...gone).catch(() => undefined),
        this.redis.zrem(createdIndex, ...gone).catch(() => undefined),
      ]);
    }
    // Backfill the createdAt index when falling back from a missing/partial legacy index so subsequent paginated calls use it.
    if (limit !== undefined && files.length > 0) {
      const zaddArgs: (string | number)[] = [];
      let maxTtlMs = 1;
      for (const file of files) {
        zaddArgs.push(Math.floor(file.createdAt), file.id);
        maxTtlMs = Math.max(maxTtlMs, Math.ceil(file.expiresAt - now));
      }
      await this.redis
        .zadd(createdIndex, ...zaddArgs)
        .then(() => this.redis.pexpire(createdIndex, maxTtlMs))
        .catch(() => undefined);
    }
    files.sort((a, b) => b.createdAt - a.createdAt);
    if (limit !== undefined) return files.slice(offset, offset + limit);
    return offset > 0 ? files.slice(offset) : files;
  }

  /** The record `fileId` of `userId`, or undefined. The key names the user, so no one reaches another user's record. */
  async find(userId: string, fileId: string, now: number = Date.now()): Promise<UserConversionFile | undefined> {
    const file = parseRecord(await this.redis.get(this.recordKeyPrefix(userId) + fileId));
    return file?.userId === userId && file.expiresAt >= now ? file : undefined;
  }

  async remove(userId: string, fileId: string): Promise<boolean> {
    const removed = await this.redis.eval(
      REMOVE_FILE_LUA_SCRIPT,
      3,
      this.indexKey(userId),
      this.recordKeyPrefix(userId) + fileId,
      this.createdIndexKey(userId),
      fileId
    );
    return Number(removed) > 0;
  }

  /** Removes every record of `userId` and answers them. */
  async forget(userId: string): Promise<UserConversionFile[]> {
    const index = this.indexKey(userId);
    const createdIndex = this.createdIndexKey(userId);
    const ids = await this.redis.zrange(index, '0', '-1');
    const prefix = this.recordKeyPrefix(userId);
    const keys = ids.map((id) => prefix + id);
    const files = keys.length > 0 ? (await this.redis.mget(keys)).flatMap((raw) => parseRecord(raw) ?? []) : [];
    await this.redis.del(index, createdIndex, ...keys);
    return files;
  }
}
