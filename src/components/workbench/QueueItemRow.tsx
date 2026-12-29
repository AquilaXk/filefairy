'use client';

import React from 'react';
import { useTranslations } from '#intl';
import { ArrowRight, ChevronDown, Download, Eye, Sliders, X } from 'lucide-react';
import type { ConversionFailure } from '@/lib/conversion-failure';
import { ConversionQueueItem } from '@/lib/types';
import { getAvailableClientTargetFormats, getClientFormatByExtension } from '@/lib/registry-client';
import { resolveCompletedDownloadFilename } from '@/lib/download-filename';
import { maxFileBytes } from '@/lib/plan-limits';
import { conversionWarningMessageKey } from '@/lib/api/conversion-warnings';
import { useDownloadHref } from '@/hooks/useDownloadHref';
import { useViewerPlan } from '@/hooks/useViewerPlan';
import { useFileTooLargeMessage, useFormatBytes } from '../i18n/format';
import { useConversionFailureWording } from '../i18n/error-wording';
import { getPasswordValidationError } from './options/options-capabilities';
import { FormatIcon } from './FormatIcon';
import { unconvertibleReason } from './queue-item-convertibility';
import FormatPickerButton from './FormatPickerButton';
import { QuotaExhaustedActions } from './QuotaExhaustedActions';
import { ResultPreviewModal, canPreviewResult } from './ResultPreviewModal';

export interface QueueItemRowProps {
  item: ConversionQueueItem;
  onSelectTargetFormat: (targetFormat: string) => void;
  onOpenOptions: () => void;
  onRemove: () => void;
}

type PasswordErrorTranslator = ReturnType<typeof useTranslations<'options.password.errors'>>;

function resolveOptionError(tPassword: PasswordErrorTranslator, item: ConversionQueueItem): string | null {
  if (!item.targetFormat) return null;
  const problem = getPasswordValidationError(item.sourceFormat, item.targetFormat, item.options.password);
  return problem ? tPassword(problem) : null;
}

function resolveRowError(
  failureWording: ReturnType<typeof useConversionFailureWording>,
  item: ConversionQueueItem,
  optionError: string | null,
  blockingFileError: string | null
): string | null {
  if (blockingFileError) return blockingFileError;
  if (optionError) return optionError;
  if (item.status !== 'error') return null;
  return failureWording(item.error ?? { code: 'conversionFailed' });
}

/**
 * Where a row's conversion stands, as the accessible name of its target select states it. A conversion that ran and failed
 * reads as failed; a file over the limit or with an option the target cannot take reads as one that cannot convert, which
 * its error text explains; neither offers a retry, as the reference row does not.
 */
function rowState(item: ConversionQueueItem, isBusy: boolean, isBlocked: boolean): string {
  if (isBusy || item.status === 'completed') return item.status;
  if (isBlocked) return 'blocked';
  return item.status === 'error' ? 'failed' : 'ready';
}

/** The error line under a row, as the reference draws it: a failure badge when the conversion ran, then the reason. */
function RowError({
  message,
  ranAndFailed,
  failure,
}: Readonly<{ message: string; ranAndFailed: boolean; failure?: ConversionFailure }>) {
  const t = useTranslations('queue.row');
  return (
    <div className="col-span-full border-t border-rule pt-3 flex flex-wrap items-center gap-x-2.5 gap-y-1.5 min-w-0">
      {ranAndFailed && (
        <span className="shrink-0 inline-flex items-center px-2 py-1 rounded-xs bg-danger-soft text-danger border border-danger-edge text-xs font-medium uppercase tracking-wider">
          {t('failed')}
        </span>
      )}
      <p role="alert" className="min-w-0 text-sm text-ink">
        {message}
      </p>
      {ranAndFailed && <QuotaExhaustedActions failure={failure} />}
    </div>
  );
}

/** What a completed conversion left out, under its row: shown only when the server reported something. */
function RowWarnings({ warnings }: Readonly<{ warnings: readonly string[] }>) {
  const t = useTranslations('queue.row');
  return (
    <div className="col-span-full border-t border-rule pt-3 min-w-0">
      <p className="text-xs font-semibold text-ink-2">{t('warningsHeading')}</p>
      <ul className="mt-1 list-disc pl-4 space-y-0.5 text-xs text-ink-3">
        {warnings.map((warning) => (
          <li key={warning}>{t(conversionWarningMessageKey(warning))}</li>
        ))}
      </ul>
    </div>
  );
}

/** A running row's bar: the share a stage measured, or no value (an indeterminate bar) and the stage's name while there is none. */
function RowProgress({ item }: Readonly<{ item: ConversionQueueItem }>) {
  const t = useTranslations('queue.row');
  const tQueue = useTranslations('queue');
  const label = t(item.status === 'uploading' ? 'uploadingLabel' : 'convertingLabel', { name: item.name });
  const rounded = item.progress === undefined ? undefined : Math.round(item.progress);
  const stageName = item.status === 'uploading' ? t('uploading') : tQueue('converting');
  return (
    <div className="flex items-center gap-2.5 w-36">
      <progress value={rounded} max={100} aria-label={label} className="thread flex-1" />
      <span className="text-xs text-accent-ink tabular-nums whitespace-nowrap">{rounded === undefined ? stageName : `${rounded}%`}</span>
    </div>
  );
}

function RowStatusDisplay({ item, isBusy }: Readonly<{ item: ConversionQueueItem; isBusy: boolean }>) {
  const t = useTranslations('queue.row');
  const formatBytes = useFormatBytes();
  const downloadHref = useDownloadHref(item.resultUrl);
  const [previewOpen, setPreviewOpen] = React.useState(false);
  const showButtonRef = React.useRef<HTMLButtonElement | null>(null);
  if (isBusy) return <RowProgress item={item} />;
  if (item.status === 'completed') {
    const filename = resolveCompletedDownloadFilename(item);
    const canPreview = canPreviewResult(item.targetFormat, item.resultUrl);
    return (
      <div className="flex items-center gap-2.5">
        <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-success"><span aria-hidden="true" className="size-1.5 rounded-full bg-success" />{t('done')}</span>
        {item.resultSize !== undefined && <span className="text-xs text-ink-3 tabular-nums">{formatBytes(item.resultSize)}</span>}
        {item.unchanged && <span className="text-xs text-ink-3">{t('unchanged')}</span>}
        {canPreview && item.resultUrl && (
          <>
            <button
              ref={showButtonRef}
              type="button"
              data-testid="queue-show-preview-btn"
              onClick={() => setPreviewOpen(true)}
              aria-label={t('showLabel', { name: filename })}
              className="transition-colors inline-flex items-center justify-center gap-1.5 min-w-[44px] min-h-[44px] md:min-h-9 px-3 rounded-xs border border-rule text-sm font-medium text-ink hover:border-rule-strong hover:bg-sunken cursor-pointer"
            >
              <Eye aria-hidden="true" className="size-4" />
              <span>{t('show')}</span>
            </button>
            <ResultPreviewModal
              open={previewOpen}
              filename={filename}
              targetFormat={item.targetFormat}
              url={item.resultUrl}
              returnFocusTo={showButtonRef}
              onClose={() => setPreviewOpen(false)}
            />
          </>
        )}
        {item.resultUrl && (
          <a
            href={downloadHref}
            download={filename}
            className="btn-primary inline-flex items-center justify-center gap-1.5 min-h-[44px] md:min-h-9 px-4 rounded-xs text-sm font-medium"
          >
            <Download aria-hidden="true" className="size-4" /><span>{t('download')}</span>
          </a>
        )}
      </div>
    );
  }
  return null;
}

/**
 * One file of the queue, in the order of the reference layout: the type tile, the name over its size and format, then the
 * source badge, the target select limited to that file's targets, the options, the status and the remove button.
 */
export default function QueueItemRow({
  item,
  onSelectTargetFormat,
  onOpenOptions,
  onRemove,
}: Readonly<QueueItemRowProps>) {
  const t = useTranslations('queue.row');
  const tFormat = useTranslations('formatSelector');
  const tPassword = useTranslations('options.password.errors');
  const formatBytes = useFormatBytes();
  const fileTooLargeMessage = useFileTooLargeMessage();
  const failureWording = useConversionFailureWording();
  const isBusy = item.status === 'uploading' || item.status === 'converting';
  const plan = useViewerPlan();
  const isIdle = !isBusy && item.status !== 'completed';
  const sourceDef = getClientFormatByExtension(item.sourceFormat);
  const availableFormats = getAvailableClientTargetFormats(item.sourceFormat);
  // Read at render, not when the file was dropped: the plan of the session may answer after the drop.
  const unconvertible = isIdle ? unconvertibleReason(item, maxFileBytes(plan)) : null;
  const isOversize = unconvertible === 'oversize';
  const isEmptyFile = unconvertible === 'empty';
  const isUnsupportedFormat = unconvertible === 'unsupported';
  const isUnconvertible = unconvertible !== null;
  const hasTarget = Boolean(item.targetFormat);
  const optionError = isIdle ? resolveOptionError(tPassword, item) : null;
  const sourceLabel = item.sourceFormat ? item.sourceFormat.toUpperCase() : '';
  let blockingFileError: string | null = null;
  if (isOversize) {
    blockingFileError = fileTooLargeMessage(plan, item.size);
  } else if (isEmptyFile) {
    blockingFileError = t('emptyFile');
  } else if (isUnsupportedFormat) {
    blockingFileError = sourceLabel ? t('unsupportedFormat', { format: sourceLabel }) : t('unsupportedFile');
  }
  const rowError = isIdle ? resolveRowError(failureWording, item, optionError, blockingFileError) : null;
  const isBlocked = isUnconvertible || optionError !== null;
  const category = sourceDef?.category ?? 'other';

  return (
    <div className="rounded-xs border border-rule bg-surface px-4 py-3.5 sm:px-6 grid grid-cols-[2.75rem_minmax(0,1fr)_auto] lg:grid-cols-[2.75rem_minmax(0,1fr)_auto_auto] items-center gap-x-4 gap-y-3 min-w-0">
      <div className="size-11 flex items-center justify-center rounded-xs bg-sunken">
        <FormatIcon format={item.sourceFormat} className="size-6 text-ink-3" />
      </div>
      <div className="min-w-0">
        <p className="text-[15px] font-semibold text-ink truncate" title={item.name}>
          {item.name}
        </p>
        <p className="mt-0.5 text-xs text-ink-3 truncate">
          <span className="tabular-nums">{formatBytes(item.size)}</span>
          <span aria-hidden="true">{' · '}</span>
          <span>{sourceLabel ? tFormat('formatName', { format: sourceLabel, category }) : tFormat('unknownFile')}</span>
        </p>
      </div>

      <div className="col-span-3 row-start-2 border-t border-rule pt-3 lg:col-span-1 lg:col-start-3 lg:row-start-1 lg:border-0 lg:pt-0 flex items-center flex-wrap gap-2 lg:gap-2.5">
        <span className="inline-flex items-center gap-1.5 min-h-9 px-2.5 rounded-xs bg-sunken text-sm font-semibold text-ink">
          <FormatIcon format={item.sourceFormat} className="size-[19px] text-ink-3" />
          {sourceLabel || '-'}
        </span>
        <ArrowRight aria-hidden="true" className="size-4 text-ink-3 shrink-0" />

        <FormatPickerButton
          testId="queue-target-format-btn"
          ariaLabel={
            hasTarget
              ? t('targetLabel', { name: item.name, src: sourceLabel || tFormat('unknownFile'), tgt: item.targetFormat.toUpperCase(), state: rowState(item, isBusy, isBlocked) })
              : t('chooseTargetLabel', { name: item.name, src: sourceLabel || tFormat('unknownFile') })
          }
          disabled={isBusy || isUnconvertible}
          className="transition-colors inline-flex items-center justify-between gap-2 min-w-32 min-h-[44px] md:min-h-9 px-2.5 rounded-xs border border-rule bg-canvas text-sm text-ink hover:border-accent cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
          sourceFormat={item.sourceFormat}
          availableFormats={availableFormats}
          selectedFormatId={item.targetFormat}
          onSelect={onSelectTargetFormat}
          title={t('selectorTitle', { format: sourceLabel || item.name })}
        >
          <span>{hasTarget ? item.targetFormat.toUpperCase() : t('selectFormat')}</span>
          <ChevronDown aria-hidden="true" className="size-4 shrink-0 text-ink-3" />
        </FormatPickerButton>

        <button
          type="button"
          data-testid="queue-options-btn"
          aria-label={t('optionsLabel', { name: item.name })}
          disabled={!item.targetFormat || isBusy || isUnconvertible}
          onClick={onOpenOptions}
          className="transition-colors inline-flex items-center justify-center gap-2 min-w-[44px] min-h-[44px] md:min-h-9 px-2.5 rounded-xs border border-rule text-sm font-medium text-ink hover:border-rule-strong cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
        >
          <Sliders aria-hidden="true" className="size-4" />
          <span className="hidden sm:inline">{t('options')}</span>
        </button>

        <RowStatusDisplay item={item} isBusy={isBusy} />
      </div>

      <button
        type="button"
        aria-label={t(isBusy ? 'cancelLabel' : 'removeLabel', { name: item.name })}
        onClick={onRemove}
        className="col-start-3 row-start-1 lg:col-start-4 -mr-2 inline-flex items-center justify-center min-w-[44px] min-h-[44px] rounded-xs text-ink-3 hover:text-danger hover:bg-danger-soft transition-colors cursor-pointer"
      >
        <X aria-hidden="true" className="size-4" />
      </button>

      {rowError && <RowError message={rowError} ranAndFailed={!isBlocked} failure={item.error} />}
      {item.status === 'completed' && item.warnings && item.warnings.length > 0 && <RowWarnings warnings={item.warnings} />}
    </div>
  );
}
