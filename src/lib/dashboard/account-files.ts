import { redisKeyStore } from '@/lib/api-keys/redis-key-store';
import { MAX_FILE_HISTORY_PER_USER } from '@/lib/api-keys/user-file-history';
import { resultAvailabilities } from '@/lib/storage/retention-service';
import type { AccountFile } from './snapshot-types';

export const DEFAULT_ACCOUNT_FILES_LIMIT = 50;
export const MAX_ACCOUNT_FILES_LIMIT = MAX_FILE_HISTORY_PER_USER;

export interface ListAccountFilesOptions {
  limit?: number;
  offset?: number;
}

export interface AccountFilesPage {
  files: AccountFile[];
  hasMore: boolean;
}

/**
 * Returns one paginated slice of an account's visible (non-deleted) converted files along with an accurate `hasMore`
 * flag. When entries in the current window were already removed by retention, it advances in bounded batches up to
 * `MAX_ACCOUNT_FILES_LIMIT` so pagination never stops early or duplicates items across pages.
 */
export async function listAccountFilesPage(
  userId: string,
  now: number = Date.now(),
  options: ListAccountFilesOptions = {}
): Promise<AccountFilesPage> {
  const limit =
    options.limit !== undefined
      ? Math.max(0, Math.min(MAX_ACCOUNT_FILES_LIMIT, Math.floor(options.limit)))
      : DEFAULT_ACCOUNT_FILES_LIMIT;
  const offset = options.offset !== undefined ? Math.max(0, Math.floor(options.offset)) : 0;
  if (limit === 0) return { files: [], hasMore: false };

  const targetVisible = offset + limit + 1;
  const visible: AccountFile[] = [];
  let rawOffset = 0;

  while (visible.length < targetVisible && rawOffset < MAX_ACCOUNT_FILES_LIMIT) {
    const remainingVisibleNeeded = targetVisible - visible.length;
    const batchLimit = Math.min(MAX_ACCOUNT_FILES_LIMIT - rawOffset, remainingVisibleNeeded);
    if (batchLimit <= 0) break;

    const batch = await redisKeyStore.listUserFiles(userId, { limit: batchLimit, offset: rawOffset });
    if (batch.length === 0) break;
    rawOffset += batch.length;

    const availabilities = await resultAvailabilities(batch.map((file) => file.storageKey), now);
    for (let i = 0; i < batch.length; i++) {
      const file = batch[i];
      const availability = availabilities[i];
      if (availability?.state === 'deleted') continue;
      const expiresAt = Math.min(file.expiresAt, availability?.deleteAt ?? file.expiresAt);
      visible.push({ ...file, expiresAt, remainingSeconds: Math.max(0, Math.floor((expiresAt - now) / 1000)) });
      if (visible.length >= targetVisible) break;
    }

    if (batch.length < batchLimit) break;
  }

  const pageSlice = visible.slice(offset, offset + limit);
  const hasMore = visible.length > offset + limit;
  return { files: pageSlice, hasMore };
}

/**
 * The converted files of one account as the dashboard lists them. A file the retention rule already deleted is not listed,
 * and one that is about to go counts down to that time. The files route and the server-rendered dashboard both read it.
 */
export async function listAccountFiles(
  userId: string,
  now: number = Date.now(),
  options: ListAccountFilesOptions = {}
): Promise<AccountFile[]> {
  const { files } = await listAccountFilesPage(userId, now, options);
  return files;
}
