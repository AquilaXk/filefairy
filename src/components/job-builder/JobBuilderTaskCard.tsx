'use client';

import React from 'react';
import { ArrowDown, ArrowUp, Trash2 } from 'lucide-react';
import { useTranslations } from '#intl';
import {
  BUILDER_OPERATIONS,
  operationSpecOf,
  type BuilderTaskItem,
} from './job-builder-snippets';

const INPUT_CLASS =
  'mt-1 w-full min-h-[44px] px-3 rounded-sm bg-canvas border border-rule-strong text-base sm:text-sm text-ink';

function TaskCardOutputFields({
  baseId,
  task,
  spec,
  onChange,
  t,
}: Readonly<{
  baseId: string;
  task: BuilderTaskItem;
  spec: ReturnType<typeof operationSpecOf>;
  onChange: (patch: Partial<BuilderTaskItem>) => void;
  t: ReturnType<typeof useTranslations<'jobBuilder.taskCard'>>;
}>) {
  return (
    <>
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

      {spec.storageStyle && (
        <>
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
          <div>
            <label htmlFor={`${baseId}-prefix`} className="block text-xs font-medium text-ink-2">
              {spec.storageStyle === 'bucketPrefix' ? t('prefixLabel') : t('directoryLabel')}
            </label>
            <input
              id={`${baseId}-prefix`}
              type="text"
              placeholder={spec.storageStyle === 'bucketPrefix' ? 'converted/' : '/exports'}
              value={spec.storageStyle === 'bucketPrefix' ? task.prefix : task.directory}
              onChange={(event) =>
                onChange(
                  spec.storageStyle === 'bucketPrefix'
                    ? { prefix: event.target.value }
                    : { directory: event.target.value }
                )
              }
              className={INPUT_CLASS}
            />
          </div>
        </>
      )}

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
  onChange,
  onMoveUp,
  onMoveDown,
  onRemove,
}: Readonly<{
  task: BuilderTaskItem;
  index: number;
  total: number;
  availableInputs: readonly string[];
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

        <TaskCardOutputFields baseId={baseId} task={task} spec={spec} onChange={onChange} t={t} />
      </div>
    </div>
  );
}
