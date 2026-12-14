'use client';

import React from 'react';
import { ArrowDown, ArrowUp, Trash2 } from 'lucide-react';
import { useTranslations } from '#intl';
import {
  BUILDER_OPERATIONS,
  operationSpecOf,
  type BuilderOperationSpec,
  type BuilderTaskItem,
  type SavedStorageCredentialOption,
} from './job-builder-snippets';

const INPUT_CLASS =
  'mt-1 w-full min-h-[44px] px-3 rounded-sm bg-canvas border border-rule-strong text-base sm:text-sm text-ink';

type TaskCardT = ReturnType<typeof useTranslations<'jobBuilder.taskCard'>>;

function StorageFields({
  baseId,
  task,
  spec,
  savedCredentials,
  onChange,
  t,
}: Readonly<{
  baseId: string;
  task: BuilderTaskItem;
  spec: BuilderOperationSpec;
  savedCredentials: readonly SavedStorageCredentialOption[];
  onChange: (patch: Partial<BuilderTaskItem>) => void;
  t: TaskCardT;
}>) {
  const style = spec.storageStyle;
  if (!style) return null;
  const matching = spec.providerType
    ? savedCredentials.filter((cred) => cred.providerType === spec.providerType)
    : savedCredentials;
  const selectedSaved = matching.some((cred) => cred.id === task.credential_ref) ? task.credential_ref : '';
  const isBucket = style === 'bucketPrefix' || style === 'bucketImport';
  const isImport = style === 'bucketImport' || style === 'pathImport';

  return (
    <>
      {matching.length > 0 && (
        <div>
          <label htmlFor={`${baseId}-saved-cred`} className="block text-xs font-medium text-ink-2">
            {t('savedCredentialLabel')}
          </label>
          <select
            id={`${baseId}-saved-cred`}
            value={selectedSaved}
            onChange={(event) => onChange({ credential_ref: event.target.value })}
            className={INPUT_CLASS}
          >
            <option value="">{t('savedCredentialCustom')}</option>
            {matching.map((cred) => (
              <option key={cred.id} value={cred.id}>
                {cred.name ? `${cred.name} (${cred.id})` : cred.id}
              </option>
            ))}
          </select>
        </div>
      )}
      <div>
        <label htmlFor={`${baseId}-cred`} className="block text-xs font-medium text-ink-2">
          {t('credentialRefLabel')}
        </label>
        <input
          id={`${baseId}-cred`}
          type="text"
          placeholder={t('credentialRefPlaceholder')}
          value={task.credential_ref}
          onChange={(event) => onChange({ credential_ref: event.target.value })}
          className={`${INPUT_CLASS} font-mono`}
        />
      </div>
      {isImport && (
        <div>
          <label htmlFor={`${baseId}-object`} className="block text-xs font-medium text-ink-2">
            {isBucket ? t('objectKeyLabel') : t('remotePathLabel')}
          </label>
          <input
            id={`${baseId}-object`}
            type="text"
            placeholder={isBucket ? 'incoming/report.pdf' : '/incoming/report.pdf'}
            value={isBucket ? (task.key ?? '') : (task.path ?? '')}
            onChange={(event) =>
              onChange(isBucket ? { key: event.target.value } : { path: event.target.value })
            }
            className={INPUT_CLASS}
          />
        </div>
      )}
      <div>
        <label htmlFor={`${baseId}-prefix`} className="block text-xs font-medium text-ink-2">
          {isBucket ? t('prefixLabel') : t('directoryLabel')}
        </label>
        <input
          id={`${baseId}-prefix`}
          type="text"
          placeholder={isBucket ? 'converted/' : '/exports'}
          value={isBucket ? task.prefix : task.directory}
          onChange={(event) =>
            onChange(isBucket ? { prefix: event.target.value } : { directory: event.target.value })
          }
          className={INPUT_CLASS}
        />
      </div>
      {isImport && (
        <div>
          <label htmlFor={`${baseId}-max-objects`} className="block text-xs font-medium text-ink-2">
            {t('maxObjectsLabel')}
          </label>
          <input
            id={`${baseId}-max-objects`}
            type="number"
            min={1}
            placeholder="20"
            value={task.max_objects ?? ''}
            onChange={(event) => onChange({ max_objects: event.target.value })}
            className={INPUT_CLASS}
          />
        </div>
      )}
    </>
  );
}

function TaskCardOutputFields({
  baseId,
  task,
  spec,
  savedCredentials,
  onChange,
  t,
}: Readonly<{
  baseId: string;
  task: BuilderTaskItem;
  spec: BuilderOperationSpec;
  savedCredentials: readonly SavedStorageCredentialOption[];
  onChange: (patch: Partial<BuilderTaskItem>) => void;
  t: TaskCardT;
}>) {
  return (
    <>
      {spec.needsUpload && (
        <>
          <div>
            <label htmlFor={`${baseId}-upload-id`} className="block text-xs font-medium text-ink-2">
              {t('uploadIdLabel')}
            </label>
            <input
              id={`${baseId}-upload-id`}
              type="text"
              placeholder={t('uploadIdPlaceholder')}
              value={task.upload_id ?? ''}
              onChange={(event) => onChange({ upload_id: event.target.value })}
              className={`${INPUT_CLASS} font-mono`}
            />
          </div>
          <div>
            <label htmlFor={`${baseId}-storage-key`} className="block text-xs font-medium text-ink-2">
              {t('storageKeyLabel')}
            </label>
            <input
              id={`${baseId}-storage-key`}
              type="text"
              placeholder={t('storageKeyPlaceholder')}
              value={task.storage_key ?? ''}
              onChange={(event) => onChange({ storage_key: event.target.value })}
              className={`${INPUT_CLASS} font-mono`}
            />
          </div>
        </>
      )}

      {spec.acceptsOutputFormat && (
        <div>
          <label htmlFor={`${baseId}-fmt`} className="block text-xs font-medium text-ink-2">
            {t('outputFormatLabel')}
          </label>
          <input
            id={`${baseId}-fmt`}
            type="text"
            placeholder={t('outputFormatPlaceholder')}
            value={task.output_format}
            onChange={(event) => onChange({ output_format: event.target.value })}
            className={INPUT_CLASS}
          />
        </div>
      )}

      {spec.acceptsFilename && (
        <div>
          <label htmlFor={`${baseId}-filename`} className="block text-xs font-medium text-ink-2">
            {t('filenameLabel')}
          </label>
          <input
            id={`${baseId}-filename`}
            type="text"
            placeholder={t('filenamePlaceholder')}
            value={task.filename}
            onChange={(event) => onChange({ filename: event.target.value })}
            className={INPUT_CLASS}
          />
        </div>
      )}

      {spec.acceptsEntries && (
        <div className="sm:col-span-2">
          <label htmlFor={`${baseId}-entries`} className="block text-xs font-medium text-ink-2">
            {t('entriesLabel')}
          </label>
          <input
            id={`${baseId}-entries`}
            type="text"
            placeholder={t('entriesPlaceholder')}
            value={task.entries ?? ''}
            onChange={(event) => onChange({ entries: event.target.value })}
            className={`${INPUT_CLASS} font-mono`}
          />
        </div>
      )}

      <StorageFields
        baseId={baseId}
        task={task}
        spec={spec}
        savedCredentials={savedCredentials}
        onChange={onChange}
        t={t}
      />

      {spec.acceptsOptions && (
        <div className="sm:col-span-2">
          <label htmlFor={`${baseId}-opts`} className="block text-xs font-medium text-ink-2">
            {t('optionsJsonLabel')}
          </label>
          <input
            id={`${baseId}-opts`}
            type="text"
            placeholder={t('optionsJsonPlaceholder', { sample: '{"quality": 85}' })}
            value={task.optionsJson}
            onChange={(event) => onChange({ optionsJson: event.target.value })}
            className={`${INPUT_CLASS} font-mono`}
          />
        </div>
      )}
    </>
  );
}

export function JobBuilderTaskCard({
  task,
  index,
  total,
  availableInputs,
  savedCredentials = [],
  onChange,
  onMoveUp,
  onMoveDown,
  onRemove,
}: Readonly<{
  task: BuilderTaskItem;
  index: number;
  total: number;
  availableInputs: readonly string[];
  savedCredentials?: readonly SavedStorageCredentialOption[];
  onChange: (patch: Partial<BuilderTaskItem>) => void;
  onMoveUp: () => void;
  onMoveDown: () => void;
  onRemove: () => void;
}>) {
  const t = useTranslations('jobBuilder.taskCard');
  const spec = operationSpecOf(task.operation);
  const baseId = `jb-task-${task.id}`;
  const importOps = BUILDER_OPERATIONS.filter((item) => item.group === 'import');
  const processOps = BUILDER_OPERATIONS.filter((item) => item.group === 'process');
  const exportOps = BUILDER_OPERATIONS.filter((item) => item.group === 'export');

  return (
    <div className="p-4 rounded-md border border-rule bg-surface space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-semibold uppercase tracking-wider text-ink-3">
          {t('stepNumber', { index: index + 1 })}
        </span>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={index === 0}
            onClick={onMoveUp}
            aria-label={t('moveUp', { name: task.name })}
            className="min-w-[44px] min-h-[44px] inline-flex items-center justify-center rounded-sm border border-rule text-ink-2 hover:bg-sunken disabled:opacity-40 cursor-pointer"
          >
            <ArrowUp className="w-4 h-4" />
          </button>
          <button
            type="button"
            disabled={index >= total - 1}
            onClick={onMoveDown}
            aria-label={t('moveDown', { name: task.name })}
            className="min-w-[44px] min-h-[44px] inline-flex items-center justify-center rounded-sm border border-rule text-ink-2 hover:bg-sunken disabled:opacity-40 cursor-pointer"
          >
            <ArrowDown className="w-4 h-4" />
          </button>
          <button
            type="button"
            disabled={total <= 1}
            onClick={onRemove}
            aria-label={t('remove', { name: task.name })}
            className="min-w-[44px] min-h-[44px] inline-flex items-center justify-center rounded-sm border border-rule text-ink-3 hover:text-danger hover:bg-danger-soft disabled:opacity-40 cursor-pointer"
          >
            <Trash2 className="w-4 h-4" />
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <label htmlFor={`${baseId}-name`} className="block text-xs font-medium text-ink-2">
            {t('nameLabel')}
          </label>
          <input
            id={`${baseId}-name`}
            type="text"
            value={task.name}
            onChange={(event) => onChange({ name: event.target.value })}
            className={`${INPUT_CLASS} font-mono`}
          />
        </div>
        <div>
          <label htmlFor={`${baseId}-op`} className="block text-xs font-medium text-ink-2">
            {t('operationLabel')}
          </label>
          <select
            id={`${baseId}-op`}
            value={task.operation}
            onChange={(event) => onChange({ operation: event.target.value })}
            className={INPUT_CLASS}
          >
            <optgroup label={t('groups.import')}>
              {importOps.map((op) => (
                <option key={op.id} value={op.id}>
                  {op.id}
                </option>
              ))}
            </optgroup>
            <optgroup label={t('groups.process')}>
              {processOps.map((op) => (
                <option key={op.id} value={op.id}>
                  {op.id}
                </option>
              ))}
            </optgroup>
            <optgroup label={t('groups.export')}>
              {exportOps.map((op) => (
                <option key={op.id} value={op.id}>
                  {op.id}
                </option>
              ))}
            </optgroup>
          </select>
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        {spec.needsUrl && (
          <div className="sm:col-span-2">
            <label htmlFor={`${baseId}-url`} className="block text-xs font-medium text-ink-2">
              {t('urlLabel')}
            </label>
            <input
              id={`${baseId}-url`}
              type="url"
              placeholder="https://example.com/document.docx"
              value={task.url}
              onChange={(event) => onChange({ url: event.target.value })}
              className={INPUT_CLASS}
            />
          </div>
        )}

        {spec.needsInlineFile && (
          <div className="sm:col-span-2">
            <label htmlFor={`${baseId}-file`} className="block text-xs font-medium text-ink-2">
              {t('inlineContentLabel')}
            </label>
            <textarea
              id={`${baseId}-file`}
              rows={2}
              value={task.file}
              onChange={(event) => onChange({ file: event.target.value })}
              className="mt-1 w-full p-2.5 rounded-sm bg-canvas border border-rule-strong font-mono text-xs text-ink"
            />
          </div>
        )}

        {spec.acceptsInput && (
          <div>
            <label htmlFor={`${baseId}-input`} className="block text-xs font-medium text-ink-2">
              {t('inputLabel')}
            </label>
            {!spec.multiInput && availableInputs.length > 0 ? (
              <select
                id={`${baseId}-input`}
                value={task.input}
                onChange={(event) => onChange({ input: event.target.value })}
                className={INPUT_CLASS}
              >
                <option value="">{t('selectInput')}</option>
                {availableInputs.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
            ) : (
              <input
                id={`${baseId}-input`}
                type="text"
                placeholder={availableInputs.join(', ') || 'import-1'}
                value={task.input}
                onChange={(event) => onChange({ input: event.target.value })}
                className={`${INPUT_CLASS} font-mono`}
              />
            )}
          </div>
        )}

        <TaskCardOutputFields
          baseId={baseId}
          task={task}
          spec={spec}
          savedCredentials={savedCredentials}
          onChange={onChange}
          t={t}
        />
      </div>
    </div>
  );
}
