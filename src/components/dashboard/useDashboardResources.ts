import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from '#intl';
import type { WebhookDlqEntry } from '@/lib/api-keys/types';
import type { PublicWebhookSubscriptionRecord, WebhookDeliveryLogEntry } from '@/lib/webhooks/types';
import type { DashboardSnapshot } from '@/lib/dashboard/snapshot-types';
import type { FileWithRemaining } from './dashboard-types';
import { warnBrowserFailure } from '@/lib/browser-failure';
import { useDashboardErrorWording } from '../i18n/error-wording';
import { useReadSequence } from './useReadSequence';
import { useRecordDelete } from './useRecordDelete';

export function useFilesAndDlqController(
  enabled: boolean,
  onReportError: (error: string | null) => void,
  initial?: Pick<DashboardSnapshot, 'files' | 'dlqEntries'>
) {
  const t = useTranslations('dashboard.errors');
  const problemWording = useDashboardErrorWording();
  const readWording = useDashboardErrorWording({ untypedRefusal: 'action' });
  const [userFiles, setUserFiles] = useState<FileWithRemaining[]>(initial?.files ?? []);
  const [filesLoading, setFilesLoading] = useState(false);
  const [dlqEntries, setDlqEntries] = useState<WebhookDlqEntry[]>((initial?.dlqEntries as WebhookDlqEntry[] | undefined) ?? []);
  const [dlqLoading, setDlqLoading] = useState(false);
  const [inspectingDlq, setInspectingDlq] = useState<WebhookDlqEntry | null>(null);
  const [replayingDlqId, setReplayingDlqId] = useState<string | null>(null);
  const [dlqFeedback, setDlqFeedback] = useState<string | null>(null);
  const [webhookSubscriptions, setWebhookSubscriptions] = useState<PublicWebhookSubscriptionRecord[]>([]);
  const [webhookDeliveries, setWebhookDeliveries] = useState<WebhookDeliveryLogEntry[]>([]);
  const [creatingWebhook, setCreatingWebhook] = useState(false);
  const [busyWebhookIds, setBusyWebhookIds] = useState<string[]>([]);
  const [webhookFeedback, setWebhookFeedback] = useState<string | null>(null);
  const [createdWebhookSecret, setCreatedWebhookSecret] = useState<{ id: string; url: string; secret: string } | null>(null);
  const filesReads = useReadSequence();
  const dlqReads = useReadSequence();
  const subscriptionsReads = useReadSequence();
  const deliveriesReads = useReadSequence();

  const fetchUserFiles = useCallback(async () => {
    const isLatest = filesReads.begin();
    setFilesLoading(true);
    try {
      const res = await fetch('/api/account/files');
      const data: unknown = await res.json().catch(() => null);
      if (!isLatest()) return;
      if (!res.ok) {
        onReportError(readWording(data, res.status, t('loadFiles')));
        return;
      }
      if (data && typeof data === 'object' && 'files' in data && Array.isArray(data.files)) {
        setUserFiles(data.files as FileWithRemaining[]);
      }
    } catch (error) {
      warnBrowserFailure('Reading the converted files failed', error);
      if (isLatest()) onReportError(t('loadFilesNetwork'));
    } finally {
      if (isLatest()) setFilesLoading(false);
    }
  }, [filesReads, onReportError, readWording, t]);

  const fetchDlqEntries = useCallback(async () => {
    const isLatest = dlqReads.begin();
    setDlqLoading(true);
    try {
      const res = await fetch('/api/webhooks/dlq');
      const data: unknown = await res.json().catch(() => null);
      if (!isLatest()) return;
      if (!res.ok) {
        onReportError(readWording(data, res.status, t('loadDlq')));
        return;
      }
      if (data && typeof data === 'object' && 'entries' in data && Array.isArray(data.entries)) {
        setDlqEntries(data.entries as WebhookDlqEntry[]);
      }
    } catch (error) {
      warnBrowserFailure('Reading the failed webhooks failed', error);
      if (isLatest()) onReportError(t('loadDlqNetwork'));
    } finally {
      if (isLatest()) setDlqLoading(false);
    }
  }, [dlqReads, onReportError, readWording, t]);

  const fetchWebhookSubscriptions = useCallback(async () => {
    const isLatest = subscriptionsReads.begin();
    try {
      const res = await fetch('/api/v1/webhooks');
      const data: unknown = await res.json().catch(() => null);
      if (!isLatest()) return;
      if (res.ok && data && typeof data === 'object' && 'webhooks' in data && Array.isArray(data.webhooks)) {
        setWebhookSubscriptions(data.webhooks as PublicWebhookSubscriptionRecord[]);
      }
    } catch (error) {
      warnBrowserFailure('Reading webhook subscriptions failed', error);
    }
  }, [subscriptionsReads]);

  const fetchWebhookDeliveries = useCallback(async () => {
    const isLatest = deliveriesReads.begin();
    try {
      const res = await fetch('/api/webhooks/deliveries?limit=50');
      const data: unknown = await res.json().catch(() => null);
      if (!isLatest()) return;
      if (res.ok && data && typeof data === 'object' && 'deliveries' in data && Array.isArray(data.deliveries)) {
        setWebhookDeliveries(data.deliveries as WebhookDeliveryLogEntry[]);
      }
    } catch (error) {
      warnBrowserFailure('Reading webhook deliveries failed', error);
    }
  }, [deliveriesReads]);

  const refreshWebhooks = useCallback(async () => {
    await Promise.all([fetchWebhookSubscriptions(), fetchWebhookDeliveries()]);
  }, [fetchWebhookSubscriptions, fetchWebhookDeliveries]);

  // The read runs when the dashboard is enabled, not again when the zone switch after hydration renews the wording.
  const readersRef = useRef({ fetchUserFiles, fetchDlqEntries, refreshWebhooks });
  readersRef.current = { fetchUserFiles, fetchDlqEntries, refreshWebhooks };
  // A list the server rendered is not read again at mount.
  const filesSeeded = initial?.files !== undefined;
  const dlqSeeded = initial?.dlqEntries !== undefined;
  useEffect(() => {
    if (!enabled) return;
    if (!filesSeeded) void readersRef.current.fetchUserFiles();
    if (!dlqSeeded) void readersRef.current.fetchDlqEntries();
    if (!dlqSeeded) void readersRef.current.refreshWebhooks();
  }, [enabled, filesSeeded, dlqSeeded]);

  const hasActiveFiles = userFiles.length > 0;

  useEffect(() => {
    if (!hasActiveFiles) {
      return;
    }
    const timer = setInterval(() => {
      setUserFiles((prev) =>
        prev
          .map((file) => ({
            ...file,
            remainingSeconds: Math.max(0, file.remainingSeconds - 1),
          }))
          .filter((file) => file.remainingSeconds > 0)
      );
    }, 1000);
    return () => clearInterval(timer);
  }, [hasActiveFiles]);

  const fileDelete = useRecordDelete({
    url: (id) => `/api/account/files/${id}`,
    goneSentence: t('deleteFileGone'),
    failedSentence: t('deleteFile'),
    networkSentence: t('deleteFileNetwork'),
    warnNetworkFailure: (error) => warnBrowserFailure('Deleting a file failed', error),
    onReportError,
    onRemoved: (id) => setUserFiles((prev) => prev.filter((file) => file.id !== id)),
    refetch: fetchUserFiles,
  });

  const handleReplayWebhook = async (id: string) => {
    setReplayingDlqId(id);
    setDlqFeedback(null);
    onReportError(null);
    try {
      const res = await fetch(`/api/webhooks/dlq/${id}/replay`, { method: 'POST' });
      const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      setDlqFeedback(res.ok && data?.success ? t('replaySucceeded') : readWording(data, res.status, t('replayFailed')));
      await fetchDlqEntries();
    } catch (error) {
      warnBrowserFailure('Sending a webhook again failed', error);
      setDlqFeedback(t('replayRequestFailed'));
    } finally {
      setReplayingDlqId(null);
    }
  };

  const dlqDelete = useRecordDelete({
    url: (id) => `/api/webhooks/dlq/${id}`,
    goneSentence: t('deleteDlqGone'),
    failedSentence: t('deleteDlq'),
    networkSentence: t('deleteDlqNetwork'),
    warnNetworkFailure: (error) => warnBrowserFailure('Deleting a failed webhook failed', error),
    onReportError,
    onRemoved: (id) => setDlqEntries((prev) => prev.filter((entry) => entry.id !== id)),
    refetch: fetchDlqEntries,
  });

  const handleClearDlq = async () => {
    onReportError(null);
    try {
      const res = await fetch('/api/webhooks/dlq', { method: 'DELETE' });
      if (!res.ok) {
        const data: unknown = await res.json().catch(() => null);
        onReportError(
          problemWording(data, res.status, t('clearDlq'))
        );
        return;
      }
      setDlqEntries([]);
      setDlqFeedback(t('dlqCleared'));
    } catch (error) {
      warnBrowserFailure('Clearing the failed webhooks failed', error);
      onReportError(t('clearDlqNetwork'));
    }
  };

  const createWebhookSubscription = async (input: { url: string; events: string[] }): Promise<boolean> => {
    setCreatingWebhook(true);
    setWebhookFeedback(null);
    onReportError(null);
    try {
      const res = await fetch('/api/v1/webhooks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || typeof data !== 'object' || !('webhook' in data) || !('secret' in data)) {
        onReportError(problemWording(data, res.status, 'Could not create webhook subscription.'));
        return false;
      }
      const record = data.webhook as PublicWebhookSubscriptionRecord;
      const secret = String((data as { secret: unknown }).secret);
      setCreatedWebhookSecret({ id: record.id, url: record.url, secret });
      await refreshWebhooks();
      return true;
    } catch (error) {
      warnBrowserFailure('Creating webhook subscription failed', error);
      onReportError('Could not create webhook subscription.');
      return false;
    } finally {
      setCreatingWebhook(false);
    }
  };

  const updateWebhookSubscription = async (id: string, patch: Record<string, unknown>): Promise<void> => {
    setBusyWebhookIds((prev) => [...prev, id]);
    setWebhookFeedback(null);
    onReportError(null);
    try {
      const res = await fetch(`/api/v1/webhooks/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      if (!res.ok) {
        const data: unknown = await res.json().catch(() => null);
        onReportError(problemWording(data, res.status, 'Could not update webhook subscription.'));
        return;
      }
      await refreshWebhooks();
    } catch (error) {
      warnBrowserFailure('Updating webhook subscription failed', error);
      onReportError('Could not update webhook subscription.');
    } finally {
      setBusyWebhookIds((prev) => prev.filter((item) => item !== id));
    }
  };

  const testWebhookSubscription = async (id: string): Promise<void> => {
    setBusyWebhookIds((prev) => [...prev, id]);
    setWebhookFeedback(null);
    onReportError(null);
    try {
      const res = await fetch(`/api/v1/webhooks/${encodeURIComponent(id)}/test`, { method: 'POST' });
      const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      const delivered = Boolean(res.ok && data?.delivered);
      setWebhookFeedback(delivered ? 'Test delivery accepted.' : 'Test delivery failed.');
      await refreshWebhooks();
    } catch (error) {
      warnBrowserFailure('Sending test webhook failed', error);
      setWebhookFeedback('Test delivery failed.');
    } finally {
      setBusyWebhookIds((prev) => prev.filter((item) => item !== id));
    }
  };

  const deleteWebhookSubscription = async (id: string): Promise<void> => {
    setBusyWebhookIds((prev) => [...prev, id]);
    setWebhookFeedback(null);
    onReportError(null);
    try {
      const res = await fetch(`/api/v1/webhooks/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (!res.ok && res.status !== 404) {
        const data: unknown = await res.json().catch(() => null);
        onReportError(problemWording(data, res.status, 'Could not delete webhook subscription.'));
        return;
      }
      await refreshWebhooks();
    } catch (error) {
      warnBrowserFailure('Deleting webhook subscription failed', error);
      onReportError('Could not delete webhook subscription.');
    } finally {
      setBusyWebhookIds((prev) => prev.filter((item) => item !== id));
    }
  };

  return {
    userFiles,
    deletingFileIds: fileDelete.pendingIds,
    filesLoading,
    fetchUserFiles,
    handleDeleteFile: fileDelete.remove,
    dlqEntries,
    dlqLoading,
    inspectingDlq,
    setInspectingDlq,
    replayingDlqId,
    dlqFeedback,
    setDlqFeedback,
    fetchDlqEntries,
    handleReplayWebhook,
    handleDeleteDlq: dlqDelete.remove,
    handleClearDlq,
    webhookSubscriptions,
    webhookDeliveries,
    creatingWebhook,
    busyWebhookIds,
    webhookFeedback,
    setWebhookFeedback,
    createdWebhookSecret,
    setCreatedWebhookSecret,
    fetchWebhookSubscriptions,
    fetchWebhookDeliveries,
    refreshWebhooks,
    createWebhookSubscription,
    updateWebhookSubscription,
    testWebhookSubscription,
    deleteWebhookSubscription,
  };
}
