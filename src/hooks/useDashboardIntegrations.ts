'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from '#intl';
import { warnBrowserFailure } from '@/lib/browser-failure';
import { fetchJsonSafe, reportClientFetchError } from '@/lib/client-fetch';
import type { SandboxHashEntry } from '@/lib/api-keys/sandbox-hashes';
import type { CreateSignedUrlBaseInput, PublicSignedUrlBase } from '@/lib/signed-urls/store';
import type {
  CredentialSummary,
  CustomerStorageCredentials,
  StorageProviderType,
} from '@/lib/storage/credentials-vault';
import { useDashboardErrorWording } from '@/components/i18n/error-wording';
import { useReadSequence } from '@/components/dashboard/useReadSequence';

export interface CreatedSignedUrlBanner {
  id: string;
  name: string;
  signingSecret: string;
  baseUrl: string;
}

export interface CreateStorageCredentialInput {
  providerType: StorageProviderType;
  credentials: CustomerStorageCredentials;
  name?: string;
  ttlSeconds?: number;
}

interface IntegrationDeleteConfig {
  url: string;
  id: string;
  onWarnFailure: (error: unknown) => void;
  fallbackError: string;
  networkError: string;
  setBusy: React.Dispatch<React.SetStateAction<string[]>>;
  onReportError: (error: string | null) => void;
  problemWording: ReturnType<typeof useDashboardErrorWording>;
  refresh: () => Promise<void>;
}

async function performIntegrationDelete(cfg: IntegrationDeleteConfig): Promise<void> {
  cfg.setBusy((prev) => [...prev, cfg.id]);
  cfg.onReportError(null);
  try {
    const res = await fetch(cfg.url, { method: 'DELETE' });
    if (!res.ok && res.status !== 404) {
      const data: unknown = await res.json().catch(() => null);
      cfg.onReportError(cfg.problemWording(data, res.status, cfg.fallbackError));
      return;
    }
    await cfg.refresh();
  } catch (error) {
    cfg.onWarnFailure(error);
    cfg.onReportError(cfg.networkError);
  } finally {
    cfg.setBusy((prev) => prev.filter((item) => item !== cfg.id));
  }
}

export function useDashboardIntegrations(
  enabled: boolean,
  onReportError: (error: string | null) => void
) {
  const t = useTranslations('dashboard.integrations.errors');
  const readWording = useDashboardErrorWording({ untypedRefusal: 'action' });
  const problemWording = useDashboardErrorWording();

  const [credentials, setCredentials] = useState<CredentialSummary[]>([]);
  const [signedUrls, setSignedUrls] = useState<PublicSignedUrlBase[]>([]);
  const [sandboxHashes, setSandboxHashes] = useState<SandboxHashEntry[]>([]);
  const [maxSandboxHashes, setMaxSandboxHashes] = useState(32);
  const [loading, setLoading] = useState(false);

  const [creatingCred, setCreatingCred] = useState(false);
  const [creatingSignedUrl, setCreatingSignedUrl] = useState(false);
  const [creatingHash, setCreatingHash] = useState(false);
  const [busyCredIds, setBusyCredIds] = useState<string[]>([]);
  const [busySignedUrlIds, setBusySignedUrlIds] = useState<string[]>([]);
  const [busyHashes, setBusyHashes] = useState<string[]>([]);
  const [createdSignedUrl, setCreatedSignedUrl] = useState<CreatedSignedUrlBanner | null>(null);

  const reads = useReadSequence();
  const loadedOnceRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);

  const fetchAll = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const isLatest = reads.begin();
    setLoading(true);
    try {
      const [credsRes, urlsRes, hashesRes] = await Promise.all([
        fetchJsonSafe<Record<string, unknown>>('/api/v1/storage/credentials', { signal: controller.signal }),
        fetchJsonSafe<Record<string, unknown>>('/api/v1/signed-urls', { signal: controller.signal }),
        fetchJsonSafe<Record<string, unknown>>('/api/v1/sandbox/hashes', { signal: controller.signal }),
      ]);
      if (!isLatest()) return;

      if (credsRes.ok && Array.isArray(credsRes.data?.credentials)) {
        setCredentials(credsRes.data.credentials as CredentialSummary[]);
      } else if (!credsRes.ok) {
        onReportError(readWording(credsRes.data, credsRes.status, t('load')));
      }
      if (urlsRes.ok && Array.isArray(urlsRes.data?.signedUrls)) {
        setSignedUrls(urlsRes.data.signedUrls as PublicSignedUrlBase[]);
      } else if (!urlsRes.ok) {
        onReportError(readWording(urlsRes.data, urlsRes.status, t('load')));
      }
      if (hashesRes.ok && Array.isArray(hashesRes.data?.hashes)) {
        setSandboxHashes(hashesRes.data.hashes as SandboxHashEntry[]);
        if (typeof hashesRes.data.maxEntries === 'number') {
          setMaxSandboxHashes(hashesRes.data.maxEntries);
        }
      } else if (!hashesRes.ok) {
        onReportError(readWording(hashesRes.data, hashesRes.status, t('load')));
      }
    } catch (error) {
      if (reportClientFetchError('Reading integration resources failed', error) && isLatest()) {
        onReportError(t('loadNetwork'));
      }
    } finally {
      if (isLatest()) setLoading(false);
    }
  }, [onReportError, readWording, reads, t]);

  useEffect(() => () => {
    abortRef.current?.abort();
  }, []);

  const fetchAllRef = useRef(fetchAll);
  fetchAllRef.current = fetchAll;

  useEffect(() => {
    if (!enabled) {
      loadedOnceRef.current = false;
      return;
    }
    if (!loadedOnceRef.current) {
      loadedOnceRef.current = true;
      void fetchAllRef.current();
    }
  }, [enabled]);

  const createCredential = useCallback(
    async (input: CreateStorageCredentialInput): Promise<boolean> => {
      setCreatingCred(true);
      onReportError(null);
      try {
        const res = await fetch('/api/v1/storage/credentials', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(input),
        });
        const data: unknown = await res.json().catch(() => null);
        if (!res.ok) {
          onReportError(problemWording(data, res.status, t('createCredential')));
          return false;
        }
        await fetchAll();
        return true;
      } catch (error) {
        warnBrowserFailure('Saving storage credential failed', error);
        onReportError(t('network'));
        return false;
      } finally {
        setCreatingCred(false);
      }
    },
    [fetchAll, onReportError, problemWording, t]
  );

  const deleteCredential = useCallback(
    (id: string) =>
      performIntegrationDelete({
        url: `/api/v1/storage/credentials/${encodeURIComponent(id)}`,
        id,
        onWarnFailure: (error) => warnBrowserFailure('Deleting storage credential failed', error),
        fallbackError: t('deleteCredential'),
        networkError: t('network'),
        setBusy: setBusyCredIds,
        onReportError,
        problemWording,
        refresh: fetchAll,
      }),
    [fetchAll, onReportError, problemWording, t]
  );

  const createSignedUrl = useCallback(
    async (input: CreateSignedUrlBaseInput): Promise<boolean> => {
      setCreatingSignedUrl(true);
      onReportError(null);
      try {
        const res = await fetch('/api/v1/signed-urls', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(input),
        });
        const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        if (!res.ok) {
          onReportError(problemWording(data, res.status, t('createSignedUrl')));
          return false;
        }
        if (
          data &&
          data.success === true &&
          typeof data.signingSecret === 'string' &&
          typeof data.baseUrl === 'string' &&
          data.signedUrl &&
          typeof data.signedUrl === 'object'
        ) {
          const created = data.signedUrl as PublicSignedUrlBase;
          setCreatedSignedUrl({
            id: created.id,
            name: created.name,
            signingSecret: data.signingSecret,
            baseUrl: data.baseUrl,
          });
        }
        await fetchAll();
        return true;
      } catch (error) {
        warnBrowserFailure('Creating signed URL failed', error);
        onReportError(t('network'));
        return false;
      } finally {
        setCreatingSignedUrl(false);
      }
    },
    [fetchAll, onReportError, problemWording, t]
  );

  const deleteSignedUrl = useCallback(
    (id: string) =>
      performIntegrationDelete({
        url: `/api/v1/signed-urls/${encodeURIComponent(id)}`,
        id,
        onWarnFailure: (error) => warnBrowserFailure('Deleting signed URL failed', error),
        fallbackError: t('deleteSignedUrl'),
        networkError: t('network'),
        setBusy: setBusySignedUrlIds,
        onReportError,
        problemWording,
        refresh: fetchAll,
      }),
    [fetchAll, onReportError, problemWording, t]
  );

  const registerSandboxHash = useCallback(
    async (hash: string, label?: string): Promise<boolean> => {
      setCreatingHash(true);
      onReportError(null);
      try {
        const res = await fetch('/api/v1/sandbox/hashes', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ hash, ...(label ? { label } : {}) }),
        });
        const data: unknown = await res.json().catch(() => null);
        if (!res.ok) {
          onReportError(problemWording(data, res.status, t('createHash')));
          return false;
        }
        await fetchAll();
        return true;
      } catch (error) {
        warnBrowserFailure('Registering sandbox hash failed', error);
        onReportError(t('network'));
        return false;
      } finally {
        setCreatingHash(false);
      }
    },
    [fetchAll, onReportError, problemWording, t]
  );

  const deleteSandboxHash = useCallback(
    (hash: string) =>
      performIntegrationDelete({
        url: `/api/v1/sandbox/hashes/${encodeURIComponent(hash)}`,
        id: hash,
        onWarnFailure: (error) => warnBrowserFailure('Deleting sandbox hash failed', error),
        fallbackError: t('deleteHash'),
        networkError: t('network'),
        setBusy: setBusyHashes,
        onReportError,
        problemWording,
        refresh: fetchAll,
      }),
    [fetchAll, onReportError, problemWording, t]
  );

  return {
    credentials,
    signedUrls,
    sandboxHashes,
    maxSandboxHashes,
    loading,
    creatingCred,
    creatingSignedUrl,
    creatingHash,
    busyCredIds,
    busySignedUrlIds,
    busyHashes,
    createdSignedUrl,
    dismissCreatedSignedUrl: () => setCreatedSignedUrl(null),
    refresh: fetchAll,
    createCredential,
    deleteCredential,
    createSignedUrl,
    deleteSignedUrl,
    registerSandboxHash,
    deleteSandboxHash,
  };
}
