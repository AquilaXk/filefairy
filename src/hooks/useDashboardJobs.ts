'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from '#intl';
import { warnBrowserFailure } from '@/lib/browser-failure';
import { fetchJsonSafe, reportClientFetchError } from '@/lib/client-fetch';
import { useDashboardErrorWording } from '@/components/i18n/error-wording';
import { useReadSequence } from '@/components/dashboard/useReadSequence';

export interface DashboardJobItem {
  jobId: string;
  status: string;
  progress?: number;
  sourceFormat?: string;
  targetFormat?: string;
  originalFilename?: string;
  tag?: string;
  createdAt?: number;
  failedReason?: string;
}

export function useDashboardJobs(
  enabled: boolean,
  onReportError: (error: string | null) => void
) {
  const t = useTranslations('dashboard.errors');
  const readWording = useDashboardErrorWording({ untypedRefusal: 'action' });
  const problemWording = useDashboardErrorWording();
  const [jobs, setJobs] = useState<DashboardJobItem[]>([]);
  const [jobsLoading, setJobsLoading] = useState(false);
  const [cancellingJobIds, setCancellingJobIds] = useState<string[]>([]);
  const reads = useReadSequence();
  const loadedOnceRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);

  const fetchJobs = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const isLatest = reads.begin();
    setJobsLoading(true);
    try {
      const { ok, status, data } = await fetchJsonSafe('/api/v1/jobs?limit=20', { signal: controller.signal });
      if (!isLatest()) return;
      if (!ok) {
        onReportError(readWording(data, status, t('loadJobs')));
        return;
      }
      if (data && typeof data === 'object' && 'jobs' in data && Array.isArray(data.jobs)) {
        setJobs(data.jobs as DashboardJobItem[]);
      }
    } catch (error) {
      if (reportClientFetchError('Reading account jobs failed', error) && isLatest()) {
        onReportError(t('loadJobsNetwork'));
      }
    } finally {
      if (isLatest()) setJobsLoading(false);
    }
  }, [onReportError, readWording, reads, t]);

  useEffect(() => () => {
    abortRef.current?.abort();
  }, []);

  const fetchJobsRef = useRef(fetchJobs);
  fetchJobsRef.current = fetchJobs;

  useEffect(() => {
    if (!enabled) {
      loadedOnceRef.current = false;
      return;
    }
    if (!loadedOnceRef.current) {
      loadedOnceRef.current = true;
      void fetchJobsRef.current();
    }
  }, [enabled]);

  const cancelOrDeleteJob = useCallback(
    async (jobId: string) => {
      setCancellingJobIds((prev) => (prev.includes(jobId) ? prev : [...prev, jobId]));
      onReportError(null);
      try {
        const res = await fetch(`/api/v1/jobs/${encodeURIComponent(jobId)}`, { method: 'DELETE' });
        const data: unknown = await res.json().catch(() => null);
        if (!res.ok) {
          if (res.status === 404) {
            setJobs((prev) => prev.filter((job) => job.jobId !== jobId));
          } else {
            onReportError(problemWording(data, res.status, t('cancelJob')));
          }
          return;
        }
        await fetchJobs();
      } catch (error) {
        warnBrowserFailure('Cancelling a job failed', error);
        onReportError(t('cancelJobNetwork'));
      } finally {
        setCancellingJobIds((prev) => prev.filter((id) => id !== jobId));
      }
    },
    [fetchJobs, onReportError, problemWording, t]
  );

  return {
    jobs,
    jobsLoading,
    cancellingJobIds,
    fetchJobs,
    cancelOrDeleteJob,
  };
}
