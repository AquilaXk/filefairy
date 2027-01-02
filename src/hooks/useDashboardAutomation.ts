'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from '#intl';
import { warnBrowserFailure } from '@/lib/browser-failure';
import { fetchJsonSafe, reportClientFetchError } from '@/lib/client-fetch';
import type { PresetCreateInput, PresetRecord } from '@/lib/presets/types';
import type { CredentialSummary } from '@/lib/storage/credentials-vault';
import type {
  PublicWatchedSourceRecord,
  WatchedSourceCreateInput,
  WatchedSourcePollResult,
} from '@/lib/watched-sources/types';
import { useDashboardErrorWording } from '@/components/i18n/error-wording';
import { useReadSequence } from '@/components/dashboard/useReadSequence';

export interface PollFeedback {
  id: string;
  result: WatchedSourcePollResult;
}

function parseWatchedSourcePollResult(data: Record<string, unknown> | null): WatchedSourcePollResult | null {
  if (!data || data.polled !== true) return null;
  const triggeredJobIds = Array.isArray(data.triggeredJobIds)
    ? data.triggeredJobIds.filter((item): item is string => typeof item === 'string')
    : [];
  return {
    polled: true,
    seeded: data.seeded === true,
    discovered: typeof data.discovered === 'number' ? data.discovered : 0,
    triggeredJobIds,
    skipped: typeof data.skipped === 'number' ? data.skipped : 0,
    ...(typeof data.lastError === 'string' ? { lastError: data.lastError } : {}),
  };
}

export function useDashboardAutomation(
  enabled: boolean,
  onReportError: (error: string | null) => void
) {
  const t = useTranslations('dashboard.automation.errors');
  const readWording = useDashboardErrorWording({ untypedRefusal: 'action' });
  const problemWording = useDashboardErrorWording();

  const [presets, setPresets] = useState<PresetRecord[]>([]);
  const [watchedSources, setWatchedSources] = useState<PublicWatchedSourceRecord[]>([]);
  const [credentials, setCredentials] = useState<CredentialSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [creatingPreset, setCreatingPreset] = useState(false);
  const [creatingWatch, setCreatingWatch] = useState(false);
  const [busyWatchIds, setBusyWatchIds] = useState<string[]>([]);
  const [busyPresetIds, setBusyPresetIds] = useState<string[]>([]);
  const [pollFeedback, setPollFeedback] = useState<PollFeedback | null>(null);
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
      const [presetsRes, watchesRes, credsRes] = await Promise.all([
        fetchJsonSafe<Record<string, unknown>>('/api/v1/presets', { signal: controller.signal }),
        fetchJsonSafe<Record<string, unknown>>('/api/v1/watched-sources', { signal: controller.signal }),
        fetchJsonSafe<Record<string, unknown>>('/api/v1/storage/credentials', { signal: controller.signal }),
      ]);
      if (!isLatest()) return;
      if (presetsRes.ok && Array.isArray(presetsRes.data?.presets)) {
        setPresets(presetsRes.data.presets as PresetRecord[]);
      } else if (!presetsRes.ok) {
        onReportError(readWording(presetsRes.data, presetsRes.status, t('load')));
      }
      if (watchesRes.ok && Array.isArray(watchesRes.data?.watchedSources)) {
        setWatchedSources(watchesRes.data.watchedSources as PublicWatchedSourceRecord[]);
      } else if (!watchesRes.ok) {
        onReportError(readWording(watchesRes.data, watchesRes.status, t('load')));
      }
      if (credsRes.ok && Array.isArray(credsRes.data?.credentials)) {
        setCredentials(credsRes.data.credentials as CredentialSummary[]);
      }
    } catch (error) {
      if (reportClientFetchError('Reading automation settings failed', error) && isLatest()) {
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

  const createPreset = useCallback(
    async (input: PresetCreateInput): Promise<boolean> => {
      setCreatingPreset(true);
      onReportError(null);
      try {
        const { ok, status, data } = await fetchJsonSafe('/api/v1/presets', {
          method: 'POST',
          json: input,
        });
        if (!ok) {
          onReportError(problemWording(data, status, t('createPreset')));
          return false;
        }
        await fetchAll();
        return true;
      } catch (error) {
        warnBrowserFailure('Creating preset failed', error);
        onReportError(t('network'));
        return false;
      } finally {
        setCreatingPreset(false);
      }
    },
    [fetchAll, onReportError, problemWording, t]
  );

  const deletePreset = useCallback(
    async (id: string) => {
      setBusyPresetIds((prev) => [...prev, id]);
      onReportError(null);
      try {
        const { ok, status, data } = await fetchJsonSafe(`/api/v1/presets/${encodeURIComponent(id)}`, { method: 'DELETE' });
        if (!ok && status !== 404) {
          onReportError(problemWording(data, status, t('deletePreset')));
          return;
        }
        await fetchAll();
      } catch (error) {
        warnBrowserFailure('Deleting preset failed', error);
        onReportError(t('network'));
      } finally {
        setBusyPresetIds((prev) => prev.filter((item) => item !== id));
      }
    },
    [fetchAll, onReportError, problemWording, t]
  );

  const createWatchedSource = useCallback(
    async (input: WatchedSourceCreateInput): Promise<boolean> => {
      setCreatingWatch(true);
      onReportError(null);
      try {
        const { ok, status, data } = await fetchJsonSafe('/api/v1/watched-sources', {
          method: 'POST',
          json: input,
        });
        if (!ok) {
          onReportError(problemWording(data, status, t('createWatch')));
          return false;
        }
        await fetchAll();
        return true;
      } catch (error) {
        warnBrowserFailure('Creating watched source failed', error);
        onReportError(t('network'));
        return false;
      } finally {
        setCreatingWatch(false);
      }
    },
    [fetchAll, onReportError, problemWording, t]
  );

  const toggleWatchedSource = useCallback(
    async (id: string, nextEnabled: boolean) => {
      setBusyWatchIds((prev) => [...prev, id]);
      onReportError(null);
      try {
        const { ok, status, data } = await fetchJsonSafe(`/api/v1/watched-sources/${encodeURIComponent(id)}`, {
          method: 'PATCH',
          json: { enabled: nextEnabled },
        });
        if (!ok) {
          onReportError(problemWording(data, status, t('updateWatch')));
          return;
        }
        await fetchAll();
      } catch (error) {
        warnBrowserFailure('Updating watched source failed', error);
        onReportError(t('network'));
      } finally {
        setBusyWatchIds((prev) => prev.filter((item) => item !== id));
      }
    },
    [fetchAll, onReportError, problemWording, t]
  );

  const pollWatchedSource = useCallback(
    async (id: string) => {
      setBusyWatchIds((prev) => [...prev, id]);
      onReportError(null);
      try {
        const { ok, status, data } = await fetchJsonSafe<Record<string, unknown>>(
          `/api/v1/watched-sources/${encodeURIComponent(id)}/poll`,
          { method: 'POST' }
        );
        if (!ok) {
          onReportError(problemWording(data, status, t('pollWatch')));
          return;
        }
        const pollResult = parseWatchedSourcePollResult(data);
        if (pollResult) {
          setPollFeedback({ id, result: pollResult });
        }
        await fetchAll();
      } catch (error) {
        warnBrowserFailure('Polling watched source failed', error);
        onReportError(t('network'));
      } finally {
        setBusyWatchIds((prev) => prev.filter((item) => item !== id));
      }
    },
    [fetchAll, onReportError, problemWording, t]
  );

  const deleteWatchedSource = useCallback(
    async (id: string) => {
      setBusyWatchIds((prev) => [...prev, id]);
      onReportError(null);
      try {
        const { ok, status, data } = await fetchJsonSafe(`/api/v1/watched-sources/${encodeURIComponent(id)}`, {
          method: 'DELETE',
        });
        if (!ok && status !== 404) {
          onReportError(problemWording(data, status, t('deleteWatch')));
          return;
        }
        await fetchAll();
      } catch (error) {
        warnBrowserFailure('Deleting watched source failed', error);
        onReportError(t('network'));
      } finally {
        setBusyWatchIds((prev) => prev.filter((item) => item !== id));
      }
    },
    [fetchAll, onReportError, problemWording, t]
  );

  return {
    presets,
    watchedSources,
    credentials,
    loading,
    creatingPreset,
    creatingWatch,
    busyWatchIds,
    busyPresetIds,
    pollFeedback,
    dismissPollFeedback: () => setPollFeedback(null),
    refresh: fetchAll,
    createPreset,
    deletePreset,
    createWatchedSource,
    toggleWatchedSource,
    pollWatchedSource,
    deleteWatchedSource,
  };
}
