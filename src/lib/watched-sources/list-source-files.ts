import path from 'node:path';
import {
  AzureBlobStorageAdapter,
  createStorageAdapter,
  GcsStorageAdapter,
  S3StorageAdapter,
  SftpStorageAdapter,
  SwiftStorageAdapter,
  WebDavStorageAdapter,
} from '../storage/adapters';
import { credentialsVault, type CustomerStorageCredentials } from '../storage/credentials-vault';
import { joinRemotePath } from '../storage/customer-storage-paths';
import { listS3Files } from '../storage/s3-customer-listing';
import { FORMAT_REGISTRY } from '../registry';
import {
  MAX_FILES_PER_WATCH_LISTING,
  type ListableStorageProvider,
  type WatchedSourceListEntry,
  type WatchedSourceSourceConfig,
} from './types';

const COMPOUND_FORMAT_SUFFIXES: readonly string[] = Object.keys(FORMAT_REGISTRY)
  .filter((key) => key.includes('.'))
  .sort((a, b) => b.length - a.length);

function matchesExcludePrefix(provider: ListableStorageProvider, key: string, excludePrefix: string | undefined): boolean {
  if (!excludePrefix) return false;
  if (provider === 'sftp' || provider === 'webdav') {
    const normExcl = excludePrefix.replace(/^\/+|\/+$/g, '').replace(/\/+/g, '/');
    const normKey = key.replace(/^\/+/, '').replace(/\/+/g, '/');
    return normExcl !== '' && (normKey === normExcl || normKey.startsWith(`${normExcl}/`));
  }
  const normExcl = excludePrefix.replace(/^\/+/, '');
  const normKey = key.replace(/^\/+/, '');
  return normExcl !== '' && normKey.startsWith(normExcl);
}

/** Collects both the trailing dot extension (e.g. `gz`) and any known compound suffix (e.g. `tar.gz`). */
export function collectEntryExtensions(key: string): string[] {
  const found: string[] = [];
  const lower = path.posix.basename(key).toLowerCase();
  for (const compound of COMPOUND_FORMAT_SUFFIXES) {
    if (lower.endsWith(`.${compound}`)) {
      found.push(compound);
      break;
    }
  }
  const trailing = path.posix.extname(lower).replace(/^\./, '');
  if (trailing && !found.includes(trailing)) {
    found.push(trailing);
  }
  return found;
}

function matchesIncludeExtensions(key: string, includeExtensions: readonly string[] | undefined): boolean {
  if (!includeExtensions || includeExtensions.length === 0) return true;
  const exts = collectEntryExtensions(key);
  return exts.some((ext) => includeExtensions.includes(ext));
}

export function filterAndSortSourceEntries(
  provider: ListableStorageProvider,
  entries: ReadonlyArray<WatchedSourceListEntry>,
  source: Pick<WatchedSourceSourceConfig, 'excludePrefix' | 'includeExtensions'>
): WatchedSourceListEntry[] {
  const filtered: WatchedSourceListEntry[] = [];
  for (const entry of entries) {
    if (!entry.key || entry.key.endsWith('/')) continue;
    if (matchesExcludePrefix(provider, entry.key, source.excludePrefix)) continue;
    if (!matchesIncludeExtensions(entry.key, source.includeExtensions)) continue;
    filtered.push({ key: entry.key, size: entry.size });
  }
  return filtered.sort((a, b) => {
    if (a.key < b.key) return -1;
    if (a.key > b.key) return 1;
    return 0;
  });
}

async function listViaCredentials(
  credentials: CustomerStorageCredentials,
  prefix: string,
  maxFiles: number
): Promise<WatchedSourceListEntry[]> {
  const adapter = createStorageAdapter(credentials);
  if (adapter instanceof S3StorageAdapter) {
    return listS3Files(adapter, prefix, maxFiles);
  }
  if (adapter instanceof GcsStorageAdapter || adapter instanceof AzureBlobStorageAdapter || adapter instanceof SwiftStorageAdapter) {
    const items = await adapter.listObjects(prefix, maxFiles);
    return items.map((item) => ({ key: item.path, size: item.size }));
  }
  if (adapter instanceof SftpStorageAdapter || adapter instanceof WebDavStorageAdapter) {
    const items = await adapter.listDirectory(prefix, maxFiles);
    return items.map((item) => ({
      key: joinRemotePath(prefix, item.name),
      size: item.size,
    }));
  }
  throw new Error(`Unsupported watched source storage provider "${credentials.type}".`);
}

/** Lists bounded files under a watched source's prefix/directory, filtered and sorted deterministically. */
export async function listWatchedSourceFiles(
  source: WatchedSourceSourceConfig,
  userId: string,
  maxFiles = MAX_FILES_PER_WATCH_LISTING,
  resolvedCredentials?: CustomerStorageCredentials
): Promise<{
  provider: ListableStorageProvider;
  entries: WatchedSourceListEntry[];
}> {
  const credentials = resolvedCredentials ?? (await credentialsVault.get(source.credentialId, userId));
  if (!credentials) {
    throw new Error(`Source credential "${source.credentialId}" was not found or has expired.`);
  }
  if (credentials.type === 'http') {
    throw new Error('HTTP credentials do not support directory listing for watched sources.');
  }
  const raw = await listViaCredentials(credentials, source.prefix, maxFiles);
  const provider = credentials.type as ListableStorageProvider;
  return {
    provider,
    entries: filterAndSortSourceEntries(provider, raw, source),
  };
}
