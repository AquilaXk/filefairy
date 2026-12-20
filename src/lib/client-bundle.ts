'use client';

import { streamZipReadable, type StreamingZipEntry } from './archive/streaming-zip';
import { downloadZipStream, materializeZipStreamUrl, triggerAnchorDownload } from './download-blob';

export interface ServerBundleEntry {
  key: string;
  name: string;
}

export class BundleUnavailableKeysError extends Error {
  readonly unavailableKeys: readonly string[];

  constructor(unavailableKeys: readonly string[], message?: string) {
    super(message || 'One or more files in this bundle are no longer available.');
    this.name = 'BundleUnavailableKeysError';
    this.unavailableKeys = unavailableKeys;
  }
}

/**
 * Prepares a single-use server-side ZIP download ticket via `/api/storage/bundle?prepare=1`
 * and triggers an anchor download. Throws `BundleUnavailableKeysError` when the server reports
 * 404/410 with `unavailableKeys`.
 */
export async function requestPreparedServerBundle(
  files: readonly ServerBundleEntry[],
  archiveName: string,
  options?: { signal?: AbortSignal; fallbackErrorPrefix?: string }
): Promise<void> {
  const res = await fetch('/api/storage/bundle?prepare=1', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ archiveName, files }),
    signal: options?.signal,
  });
  if (res.ok) {
    const body = (await res.json().catch(() => null)) as { downloadUrl?: unknown } | null;
    if (typeof body?.downloadUrl !== 'string' || body.downloadUrl.length === 0) {
      throw new Error('Bundle download URL missing from server response.');
    }
    triggerAnchorDownload(body.downloadUrl, archiveName);
    return;
  }

  const errorBody = (await res.json().catch(() => null)) as { error?: unknown; unavailableKeys?: unknown } | null;
  if ((res.status === 404 || res.status === 410) && Array.isArray(errorBody?.unavailableKeys)) {
    const missing = errorBody.unavailableKeys.filter((k): k is string => typeof k === 'string');
    if (missing.length > 0) {
      const serverMessage = typeof errorBody?.error === 'string' && errorBody.error ? errorBody.error : undefined;
      throw new BundleUnavailableKeysError(missing, serverMessage);
    }
  }
  const prefix = options?.fallbackErrorPrefix ?? 'Bundle download failed';
  throw new Error(
    typeof errorBody?.error === 'string' && errorBody.error ? errorBody.error : `${prefix} (${res.status})`
  );
}

export interface ClientBundleUrlEntry {
  name: string;
  url: string;
}

/**
 * Streams a list of client-accessible URLs directly into a browser-side ZIP download,
 * canceling unread response streams cleanly on abort or error.
 */
export async function downloadUrlsAsZipStream(
  entries: readonly ClientBundleUrlEntry[],
  archiveName: string,
  options?: { signal?: AbortSignal }
): Promise<void> {
  async function* generateEntries(): AsyncGenerator<StreamingZipEntry, void, undefined> {
    let activeBody: ReadableStream<Uint8Array> | null = null;
    try {
      for (const entry of entries) {
        const res = await fetch(entry.url, { signal: options?.signal });
        if (!res.ok) {
          await res.body?.cancel().catch(() => undefined);
          throw new Error(`Could not fetch "${entry.name}"`);
        }
        if (res.body) {
          activeBody = res.body;
          yield { name: entry.name, data: res.body };
          activeBody = null;
        } else {
          const blob = await res.blob();
          yield { name: entry.name, data: blob, size: blob.size };
        }
      }
    } finally {
      if (activeBody) {
        await activeBody.cancel().catch(() => undefined);
      }
    }
  }

  await downloadZipStream(streamZipReadable(generateEntries()), archiveName);
}

export { materializeZipStreamUrl, streamZipReadable, triggerAnchorDownload, type StreamingZipEntry };
