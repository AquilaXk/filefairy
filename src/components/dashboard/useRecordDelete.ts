import { useCallback, useRef, useState } from 'react';
import { fetchJsonSafe } from '@/lib/client-fetch';
import { useDashboardErrorWording } from '../i18n/error-wording';

const HTTP_NOT_FOUND = 404;

export interface RecordDeleteOptions {
  /** The route that deletes the record of `id`. */
  url: (id: string) => string;
  /** A 404: the record was gone before the request. */
  goneSentence: string;
  /** Any other refusal or failure the answer does not word by its code. */
  failedSentence: string;
  /** The request never reached the server. */
  networkSentence: string;
  /** Writes the English reason of a request that never reached the server to the console (`warnBrowserFailure`). */
  warnNetworkFailure: (error: unknown) => void;
  onReportError: (error: string | null) => void;
  /** The record is gone, deleted now or before (`wasGone`): the caller drops its row. */
  onRemoved: (id: string, wasGone: boolean) => void;
  /** Reads the list again; the list applies only its latest read (`useReadSequence`), so an older read cannot bring the row back. */
  refetch: () => Promise<void>;
}

/**
 * The deletion of a dashboard record (a converted file, a failed webhook, an API key): one request per record at a time, a
 * 404 read as "already gone" with the row dropped, any other refusal worded by its code, and the list read again after an
 * answer that removed the record. `remove` answers the sentence of a failure, or null; with `reportFailure` false the failure is
 * only answered, for a dialog that shows it itself (a page-level message would sit behind the modal).
 */
export function useRecordDelete({
  url, goneSentence, failedSentence, networkSentence, warnNetworkFailure, onReportError, onRemoved, refetch,
}: RecordDeleteOptions) {
  const errorWording = useDashboardErrorWording();
  const pending = useRef(new Set<string>());
  const [pendingIds, setPendingIds] = useState<readonly string[]>([]);

  const setPending = useCallback((id: string, isPending: boolean) => {
    if (isPending) pending.current.add(id);
    else pending.current.delete(id);
    setPendingIds([...pending.current]);
  }, []);

  const remove = async (id: string, reportFailure = true): Promise<string | null> => {
    if (pending.current.has(id)) return null;
    setPending(id, true);
    onReportError(null);
    try {
      const { ok, status, data } = await fetchJsonSafe(url(id), { method: 'DELETE' });
      if (ok || status === HTTP_NOT_FOUND) {
        const wasGone = !ok;
        if (wasGone) onReportError(goneSentence);
        onRemoved(id, wasGone);
        await refetch();
        return null;
      }
      const sentence = errorWording(data, status, failedSentence);
      if (reportFailure) onReportError(sentence);
      return sentence;
    } catch (error) {
      warnNetworkFailure(error);
      if (reportFailure) onReportError(networkSentence);
      return networkSentence;
    } finally {
      setPending(id, false);
    }
  };

  return { pendingIds, remove };
}
