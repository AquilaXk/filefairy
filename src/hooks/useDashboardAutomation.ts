'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from '#intl';
import { warnBrowserFailure } from '@/lib/browser-failure';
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

  const fetchAll = useCallback(async () => {
    const isLatest = reads.begin();
    setLoading(true);
    try {
      const [presetsRes, watchesRes, credsRes] = await Promise.all([
        fetch('/api/v1/presets'),
        fetch('/api/v1/watched-sources'),
        fetch('/api/v1/storage/credentials'),
      ]);
      const [presetsData, watchesData, credsData] = await Promise.all([
        presetsRes.json().catch(() => null) as Promise<Record<string, unknown> | null>,
        watchesRes.json().catch(() => null) as Promise<Record<string, unknown> | null>,
        credsRes.json().catch(() => null) as Promise<Record<string, unknown> | null>,
      ]);
      if (!isLatest()) return;
      if (presetsRes.ok && Array.isArray(presetsData?.presets)) {
        setPresets(presetsData.presets as PresetRecord[]);
      } else if (!presetsRes.ok) {
        onReportError(readWording(presetsData, presetsRes.status, t('load')));
      }
      if (watchesRes.ok && Array.isArray(watchesData?.watchedSources)) {
        setWatchedSources(watchesData.watchedSources as PublicWatchedSourceRecord[]);
      } else if (!watchesRes.ok) {
        onReportError(readWording(watchesData, watchesRes.status, t('load')));
      }
      if (credsRes.ok && Array.isArray(credsData?.credentials)) {
        setCredentials(credsData.credentials as CredentialSummary[]);
      }
    } catch (error) {
      warnBrowserFailure('Reading automation settings failed', error);
      if (isLatest()) onReportError(t('loadNetwork'));
    } finally {
      if (isLatest()) setLoading(false);
    }
  }, [onReportError, readWording, reads, t]);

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
        const res = await fetch('/api/v1/presets', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(input),
        });
        const data: unknown = await res.json().catch(() => null);
        if (!res.ok) {
          onReportError(problemWording(data, res.status, t('createPreset')));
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
        const res = await fetch(`/api/v1/presets/${encodeURIComponent(id)}`, { method: 'DELETE' });
        if (!res.ok && res.status !== 404) {
          const data: unknown = await res.json().catch(() => null);
          onReportError(problemWording(data, res.status, t('deletePreset')));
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
        const res = await fetch('/api/v1/watched-sources', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(input),
        });
        const data: unknown = await res.json().catch(() => null);
        if (!res.ok) {
          onReportError(problemWording(data, res.status, t('createWatch')));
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
        const res = await fetch(`/api/v1/watched-sources/${encodeURIComponent(id)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: nextEnabled }),
        });
        const data: unknown = await res.json().catch(() => null);
        if (!res.ok) {
          onReportError(problemWording(data, res.status, t('updateWatch')));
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
        const res = await fetch(`/api/v1/watched-sources/${encodeURIComponent(id)}/poll`, { method: 'POST' });
        const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        if (!res.ok) {
          onReportError(problemWording(data, res.status, t('pollWatch')));
          return;
        }
        if (data && data.polled === true) {
          setPollFeedback({ id, result: data as unknown as WatchedSourcePollResult });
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
        const res = await fetch(`/api/v1/watched-sources/${encodeURIComponent(id)}`, { method: 'DELETE' });
        if (!res.ok && res.status !== 404) {
          const data: unknown = await res.json().catch(() => null);
          onReportError(problemWording(data, res.status, t('deleteWatch')));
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
