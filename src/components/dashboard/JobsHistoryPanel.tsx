import React, { useRef, useState } from 'react';
import { useFormatter, useTranslations } from '#intl';
import { Clock, Download, Eye, FileText, Loader2, RefreshCw, Trash2, XCircle } from 'lucide-react';
import { Link } from '@/i18n/navigation';
import type { DashboardJobItem } from '@/hooks/useDashboardJobs';
import type { FileWithRemaining } from './dashboard-types';
import { useFormatBytes } from '../i18n/format';
import { useRetentionLabel } from './useRetentionLabel';
import { ConfirmDialog } from './ConfirmDialog';
import { ResultPreviewModal, canPreviewResult } from '../workbench/ResultPreviewModal';

function isActiveJobStatus(status: string): boolean {
  return status === 'waiting' || status === 'active' || status === 'delayed';
}

function jobStatusTone(status: string): string {
  if (status === 'completed') return 'bg-success-soft text-success border-success-edge';
  if (status === 'failed') return 'bg-danger-soft text-danger border-danger-edge';
  if (isActiveJobStatus(status)) return 'bg-accent-soft text-accent-ink border-accent-edge';
  return 'bg-sunken text-ink-2 border-rule';
}

function renderJobActionIcon(pending: boolean, active: boolean) {
  if (pending) return <Loader2 className="w-3.5 h-3.5 animate-spin" />;
  if (active) return <XCircle className="w-3.5 h-3.5" />;
  return <Trash2 className="w-3.5 h-3.5" />;
}

function ActiveJobsSection({
  jobs,
  jobsLoading,
  cancellingJobIds,
  onRefreshJobs,
  onCancelJob,
}: Readonly<{
  jobs: readonly DashboardJobItem[];
  jobsLoading: boolean;
  cancellingJobIds: readonly string[];
  onRefreshJobs?: () => void;
  onCancelJob: (jobId: string) => void;
}>) {
  const t = useTranslations('dashboard.jobs');
  const format = useFormatter();

  return (
    <section aria-label={t('heading')} className="border-t border-rule pt-6 mb-8">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-4">
        <div>
          <h2 className="text-xl text-ink">{t('heading')}</h2>
          <p className="text-sm text-ink-2">{t('intro')}</p>
        </div>
        {onRefreshJobs && (
          <button
            type="button"
            onClick={onRefreshJobs}
            disabled={jobsLoading}
            className="min-h-[44px] inline-flex items-center gap-2 px-4 py-2 rounded-sm border border-rule text-xs font-semibold hover:bg-sunken transition-colors self-start sm:self-auto"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${jobsLoading ? 'animate-spin' : ''}`} />
            <span>{t('refresh')}</span>
          </button>
        )}
      </div>

      {jobs.length === 0 ? (
        <p className="text-sm text-ink-3 py-6 px-4 border border-dashed border-rule rounded-sm">{t('empty')}</p>
      ) : (
        <div className="overflow-x-auto max-w-full">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-rule text-ink-3 text-xs">
                <th className="pb-3 pr-4 font-medium">{t('columns.job')}</th>
                <th className="pb-3 pr-4 font-medium">{t('columns.status')}</th>
                <th className="pb-3 pr-4 font-medium">{t('columns.tag')}</th>
                <th className="pb-3 pr-4 font-medium">{t('columns.created')}</th>
                <th className="pb-3 font-medium text-right">{t('columns.actions')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-rule">
              {jobs.map((job) => {
                const pending = cancellingJobIds.includes(job.jobId);
                const active = isActiveJobStatus(job.status);
                const pair =
                  job.sourceFormat && job.targetFormat
                    ? `${job.sourceFormat.toUpperCase()} → ${job.targetFormat.toUpperCase()}`
                    : '';
                return (
                  <tr key={job.jobId} className="hover:bg-sunken/50">
                    <td className="py-3 pr-4">
                      <div className="font-mono text-xs text-ink break-all">{job.jobId}</div>
                      {(job.originalFilename || pair) && (
                        <div className="text-xs text-ink-3 mt-0.5 truncate max-w-xs">
                          {[job.originalFilename, pair].filter(Boolean).join(' · ')}
                        </div>
                      )}
                    </td>
                    <td className="py-3 pr-4 whitespace-nowrap">
                      <span className={`inline-flex items-center px-2 py-0.5 rounded-sm text-xs font-medium border ${jobStatusTone(job.status)}`}>
                        {job.status}
                      </span>
                    </td>
                    <td className="py-3 pr-4 text-xs text-ink-2 whitespace-nowrap">
                      {job.tag ? <span className="px-2 py-0.5 rounded-sm bg-sunken border border-rule">{job.tag}</span> : '-'}
                    </td>
                    <td className="py-3 pr-4 text-xs text-ink-2 whitespace-nowrap">
                      {job.createdAt
                        ? format.dateTime(new Date(job.createdAt), { dateStyle: 'medium', timeStyle: 'short' })
                        : '-'}
                    </td>
                    <td className="py-3 text-right whitespace-nowrap">
                      <button
                        type="button"
                        disabled={pending}
                        onClick={() => onCancelJob(job.jobId)}
                        aria-label={t(active ? 'cancelLabel' : 'deleteLabel', { id: job.jobId })}
                        className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center gap-1.5 px-3 rounded-sm border border-rule text-xs font-medium text-ink-2 hover:text-danger hover:bg-danger-soft transition-colors disabled:opacity-50 cursor-pointer"
                      >
                        {renderJobActionIcon(pending, active)}
                        <span>{t(active ? 'cancel' : 'delete')}</span>
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

interface JobsHistoryPanelProps {
  files: FileWithRemaining[];
  /** The files whose delete request is still running; their button is off so a second click sends no second request. */
  deletingFileIds: readonly string[];
  loading: boolean;
  onRefresh: () => void;
  onDeleteFile: (id: string) => void;
  jobs?: readonly DashboardJobItem[];
  jobsLoading?: boolean;
  cancellingJobIds?: readonly string[];
  onRefreshJobs?: () => void;
  onCancelJob?: (jobId: string) => void;
}

export function JobsHistoryPanel({
  files,
  deletingFileIds,
  loading,
  onRefresh,
  onDeleteFile,
  jobs = [],
  jobsLoading = false,
  cancellingJobIds = [],
  onRefreshJobs,
  onCancelJob,
}: Readonly<JobsHistoryPanelProps>) {
  const t = useTranslations('dashboard.files');
  const formatBytes = useFormatBytes();
  const retentionLabel = useRetentionLabel();
  const dialogText = useTranslations('dashboard.files.deleteDialog');
  const [fileToDelete, setFileToDelete] = useState<FileWithRemaining | null>(null);
  const [fileToPreview, setFileToPreview] = useState<FileWithRemaining | null>(null);
  const previewTriggerRef = useRef<HTMLButtonElement | null>(null);
  return (
    <div
      id="dashboard-panel-files"
      role="tabpanel"
      aria-labelledby="dashboard-tab-files"
      className="space-y-6"
    >
      {onCancelJob && (
        <ActiveJobsSection
          jobs={jobs}
          jobsLoading={jobsLoading}
          cancellingJobIds={cancellingJobIds}
          onRefreshJobs={onRefreshJobs}
          onCancelJob={onCancelJob}
        />
      )}
      <div className="border-t border-rule pt-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-6">
        <div>
          <h2 className="text-xl text-ink">{t('heading')}</h2>
          <p className="text-sm text-ink-2">
            {t('intro')}
          </p>
        </div>

        <button
          type="button"
          onClick={onRefresh}
          disabled={loading}
          className="min-h-[44px] inline-flex items-center gap-2 px-4 py-2 rounded-sm border border-rule text-xs font-semibold hover:bg-sunken transition-colors self-start sm:self-auto"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          <span>{t('refresh')}</span>
        </button>
      </div>

      {files.length === 0 ? (
        <div className="text-center py-14 border border-dashed border-rule rounded-sm">
          <FileText className="w-10 h-10 text-ink-3 mx-auto mb-2.5" />
          <p className="text-base font-semibold text-ink">{t('emptyHeading')}</p>
          <p className="text-xs text-ink-3 mt-1 max-w-sm mx-auto">
            {t('emptyBody')}
          </p>
          <Link
            href="/"
            className="btn-primary min-h-[44px] inline-flex items-center gap-2 mt-4 px-4 py-2 rounded-sm text-xs font-semibold"
          >
            <span>{t('openWorkbench')}</span>
          </Link>
        </div>
      ) : (
        <div className="overflow-x-auto max-w-full">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-rule text-ink-3 text-xs">
                <th className="pb-3 pr-4 font-medium">{t('columns.name')}</th>
                <th className="pb-3 pr-4 font-medium">{t('columns.format')}</th>
                <th className="pb-3 pr-4 font-medium">{t('columns.size')}</th>
                <th className="pb-3 pr-4 font-medium">{t('columns.ttl')}</th>
                <th className="pb-3 font-medium text-right">{t('columns.actions')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-rule">
              {files.map((file) => (
                <tr key={file.id} className="hover:bg-sunken/50">
                  <td className="py-3.5 pr-4 font-semibold text-ink min-w-[11rem] max-w-[18rem] break-words">
                    {file.fileName}
                  </td>
                  <td className="py-3.5 pr-4 whitespace-nowrap">
                    <span className="inline-flex items-center gap-1 text-xs font-semibold px-2 py-0.5 rounded-md bg-accent-soft text-accent-ink border border-accent-edge">
                      {t('pair', { src: file.fromFormat.toUpperCase(), tgt: file.toFormat.toUpperCase() })}
                    </span>
                  </td>
                  <td className="py-3.5 pr-4 text-xs text-ink-2 whitespace-nowrap">
                    {formatBytes(file.size)}
                  </td>
                  <td className="py-3.5 pr-4 text-xs font-medium whitespace-nowrap">
                    <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-sm bg-warning-soft text-warning border border-warning-edge">
                      <Clock className="w-3.5 h-3.5" />
                      {retentionLabel(file.remainingSeconds)}
                    </span>
                  </td>
                  <td className="py-3.5 text-right whitespace-nowrap">
                    <div className="inline-flex items-center justify-end gap-2">
                      {canPreviewResult(file.toFormat, file.downloadUrl) && (
                        <button
                          type="button"
                          data-testid="dashboard-file-preview-btn"
                          onClick={(event) => {
                            previewTriggerRef.current = event.currentTarget;
                            setFileToPreview(file);
                          }}
                          aria-label={t('previewLabel', { name: file.fileName })}
                          className="min-w-[44px] min-h-[44px] inline-flex items-center justify-center rounded-sm border border-rule text-ink-2 hover:text-ink hover:bg-sunken transition-colors cursor-pointer"
                        >
                          <Eye aria-hidden="true" className="w-4 h-4" />
                        </button>
                      )}
                      <a
                        href={file.downloadUrl}
                        download={file.fileName}
                        aria-label={t('downloadLabel', { name: file.fileName })}
                        className="btn-primary min-w-[44px] min-h-[44px] inline-flex items-center justify-center rounded-sm"
                      >
                        <Download className="w-4 h-4" />
                      </a>
                      <button
                        type="button"
                        onClick={() => setFileToDelete(file)}
                        disabled={deletingFileIds.includes(file.id)}
                        aria-label={t('deleteLabel', { name: file.fileName })}
                        className="min-w-[44px] min-h-[44px] inline-flex items-center justify-center rounded-sm border border-rule text-ink-3 hover:text-danger transition-colors disabled:opacity-60"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <ResultPreviewModal
        open={fileToPreview !== null}
        filename={fileToPreview?.fileName ?? ''}
        targetFormat={fileToPreview?.toFormat ?? ''}
        url={fileToPreview?.downloadUrl ?? ''}
        returnFocusTo={previewTriggerRef}
        onClose={() => setFileToPreview(null)}
      />

      <ConfirmDialog
        open={fileToDelete !== null}
        title={dialogText('title')}
        warning={dialogText('warning')}
        details={
          fileToDelete && (
            <dl className="px-3.5 py-3 rounded-sm bg-sunken border border-rule text-sm">
              <div className="flex gap-2">
                <dt className="text-ink-3 shrink-0">{dialogText('name')}</dt>
                <dd className="font-semibold text-ink break-all">{fileToDelete.fileName}</dd>
              </div>
            </dl>
          )
        }
        confirmLabel={dialogText('confirm')}
        cancelLabel={dialogText('cancel')}
        closeLabel={dialogText('close')}
        confirmIcon={<Trash2 aria-hidden="true" className="w-4 h-4" />}
        onConfirm={() => {
          if (fileToDelete) onDeleteFile(fileToDelete.id);
          setFileToDelete(null);
        }}
        onClose={() => setFileToDelete(null)}
      />
      </div>
    </div>
  );
}
