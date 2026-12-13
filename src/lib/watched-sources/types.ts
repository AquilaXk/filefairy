import type { ConversionOptions } from '../types';

export const WATCHED_SOURCE_ID_PATTERN = /^ws_[a-f0-9]{32}$/;
export const MAX_WATCHED_SOURCES_PER_ACCOUNT = 20;
export const MAX_FILES_PER_WATCH_LISTING = 200;
export const MAX_JOBS_PER_WATCH_TICK = 10;
export const MAX_WATCHED_SOURCES_PER_WORKER_TICK = 25;
export const MAX_SEEN_KEYS_PER_WATCH = 10_000;
export const MAX_CONSECUTIVE_FAILURES = 10;
export const MAX_WATCH_NAME_LENGTH = 100;
export const MAX_WATCH_PREFIX_LENGTH = 512;
export const MAX_WATCH_ERROR_LENGTH = 500;
export const MAX_INCLUDE_EXTENSIONS = 32;
export const MIN_POLL_INTERVAL_SECONDS = 60;
export const MAX_POLL_INTERVAL_SECONDS = 86_400;
export const DEFAULT_POLL_INTERVAL_SECONDS = 300;
export const DEFAULT_WATCHED_SOURCES_POLL_TICK_MS = 60_000;

export type ListableStorageProvider = 's3' | 'gcs' | 'azure-blob' | 'sftp' | 'webdav' | 'swift';

export const LISTABLE_STORAGE_PROVIDERS: ReadonlySet<string> = new Set<ListableStorageProvider>([
  's3',
  'gcs',
  'azure-blob',
  'sftp',
  'webdav',
  'swift',
]);

export interface WatchedSourceSourceConfig {
  credentialId: string;
  prefix: string;
  includeExtensions?: string[];
  excludePrefix?: string;
}

export interface WatchedSourceDestinationConfig {
  credentialId: string;
  prefix: string;
}

export type WatchedSourceAction =
  | { presetId: string }
  | { targetFormat: string; options?: ConversionOptions };

export interface WatchedSourceRecord {
  id: string;
  userId: string;
  name: string;
  enabled: boolean;
  seedExisting: boolean;
  source: WatchedSourceSourceConfig;
  action: WatchedSourceAction;
  destination: WatchedSourceDestinationConfig;
  pollIntervalSeconds: number;
  webhookUrl?: string;
  webhookSecret?: string;
  seeded: boolean;
  lastPolledAt?: number;
  lastTriggeredAt?: number;
  lastError?: string;
  consecutiveFailures: number;
  createdAt: number;
  updatedAt: number;
}

export interface PublicWatchedSourceRecord extends Omit<WatchedSourceRecord, 'webhookSecret'> {
  hasWebhookSecret: boolean;
}

export interface WatchedSourceCreateInput {
  name: string;
  enabled: boolean;
  seedExisting: boolean;
  source: WatchedSourceSourceConfig;
  action: WatchedSourceAction;
  destination: WatchedSourceDestinationConfig;
  pollIntervalSeconds: number;
  webhookUrl?: string;
  webhookSecret?: string;
  webhookSecretEncrypted?: string;
}

export interface WatchedSourcePollResult {
  polled: true;
  seeded: boolean;
  discovered: number;
  triggeredJobIds: string[];
  skipped: number;
  lastError?: string;
}

export interface WatchedSourceListEntry {
  key: string;
  size: number;
}

export interface WatchedSourcesWorkerTickReport {
  polledSources: number;
  triggeredJobs: number;
  failures: number;
  stoppedEarly: boolean;
}
