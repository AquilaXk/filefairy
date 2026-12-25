'use client';

import React from 'react';
import { ArrowDown, ArrowUp, Trash2 } from 'lucide-react';
import { useTranslations } from '#intl';
import {
  BUILDER_OPERATIONS,
  operationSpecOf,
  type BuilderOperationGroup,
  type BuilderOperationSpec,
  type BuilderTaskItem,
  type SavedStorageCredentialOption,
} from './job-builder-snippets';

const LABEL_CLASS = 'block text-[13px] font-medium leading-snug text-ink mb-1.5';
const INPUT_CLASS =
  'w-full min-h-[44px] md:min-h-[38px] px-3 rounded-xs bg-canvas border border-rule-strong text-base md:text-sm font-normal text-ink focus:border-accent transition-colors';
const MONO_INPUT_CLASS =
  'w-full min-h-[44px] md:min-h-[38px] px-3 rounded-xs bg-canvas border border-rule-strong text-base md:text-[13px] font-mono font-normal text-ink focus:border-accent transition-colors';
const SELECT_CLASS =
  'w-full min-h-[44px] md:min-h-[38px] pl-3 pr-10 rounded-xs bg-canvas border border-rule-strong text-base md:text-sm font-normal text-ink focus:border-accent transition-colors select-chevron cursor-pointer';
const TEXTAREA_CLASS =
  'w-full p-3 rounded-xs bg-canvas border border-rule-strong font-mono text-base md:text-[13px] leading-relaxed text-ink focus:border-accent transition-colors';
const HEADER_ICON_BTN_CLASS =
  'min-w-[44px] min-h-[44px] md:min-w-8 md:min-h-8 inline-flex items-center justify-center rounded-xs border border-rule bg-surface text-ink-2 hover:text-ink hover:border-rule-strong disabled:opacity-40 disabled:cursor-not-allowed transition-colors cursor-pointer';

const GROUP_BADGE_CLASS: Readonly<Record<BuilderOperationGroup, string>> = {
  import: 'bg-surface text-ink-2 border-rule-strong/40',
  process: 'bg-accent-soft text-accent-ink border-accent-edge',
  export: 'bg-success-soft text-success border-success-edge',
};

type TaskCardT = ReturnType<typeof useTranslations<'jobBuilder.taskCard'>>;

function inputColumnSpan(spec: BuilderOperationSpec): string {
  if (spec.storageStyle) return 'sm:col-span-5';
  if (spec.acceptsOutputFormat && spec.acceptsFilename) return 'sm:col-span-6 xl:col-span-4';
  if (spec.acceptsEntries) return 'sm:col-span-5';
  if (spec.acceptsFilename) return 'sm:col-span-6';
  return 'sm:col-span-12';
}

function filenameColumnSpan(spec: BuilderOperationSpec): string {
  if (spec.needsUpload) return 'sm:col-span-12 xl:col-span-4';
  if (spec.needsUrl && !spec.acceptsOutputFormat) return 'sm:col-span-5';
  if (spec.needsUrl && spec.acceptsOutputFormat) return 'sm:col-span-8';
  if (spec.acceptsInput && spec.acceptsOutputFormat) return 'sm:col-span-12 xl:col-span-5';
  if (spec.acceptsInput) return 'sm:col-span-6';
  return 'sm:col-span-12';
}

function outputFormatColumnSpan(spec: BuilderOperationSpec): string {
  if (spec.acceptsInput && spec.acceptsFilename) return 'sm:col-span-6 xl:col-span-3';
  if (spec.needsUrl && spec.acceptsFilename) return 'sm:col-span-4';
  return 'sm:col-span-6';
}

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

  const prefixField = (
    <div className={isImport ? 'sm:col-span-6 xl:col-span-4' : 'sm:col-span-7'}>
      <label htmlFor={`${baseId}-prefix`} className={LABEL_CLASS}>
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
  );

  const credentialFields = (
    <>
      {matching.length > 0 && (
        <div className="sm:col-span-6">
          <label htmlFor={`${baseId}-saved-cred`} className={LABEL_CLASS}>
            {t('savedCredentialLabel')}
          </label>
          <select
            id={`${baseId}-saved-cred`}
            value={selectedSaved}
            onChange={(event) => onChange({ credential_ref: event.target.value })}
            className={SELECT_CLASS}
          >
            <option value="">{t('savedCredentialCustom')}</option>
            {matching.map((cred) => (
              <option key={cred.id} value={cred.id}>
                {cred.name ? `${cred.name} (${cred.providerType})` : cred.id}
              </option>
            ))}
          </select>
        </div>
      )}
      <div className={matching.length > 0 ? 'sm:col-span-6' : 'sm:col-span-12'}>
        <label htmlFor={`${baseId}-cred`} className={LABEL_CLASS}>
          {t('credentialRefLabel')}
        </label>
        <input
          id={`${baseId}-cred`}
          type="text"
          placeholder={t('credentialRefPlaceholder')}
          value={task.credential_ref}
          onChange={(event) => onChange({ credential_ref: event.target.value })}
          className={MONO_INPUT_CLASS}
        />
      </div>
    </>
  );

  if (!isImport) {
    return (
      <>
        {prefixField}
        {credentialFields}
      </>
    );
  }

  return (
    <>
      {credentialFields}
      <div className="sm:col-span-6 xl:col-span-4">
        <label htmlFor={`${baseId}-object`} className={LABEL_CLASS}>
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
      {prefixField}
      <div className="sm:col-span-12 xl:col-span-4">
        <label htmlFor={`${baseId}-max-objects`} className={LABEL_CLASS}>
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
          <div className="sm:col-span-6 xl:col-span-4">
            <label htmlFor={`${baseId}-upload-id`} className={LABEL_CLASS}>
              {t('uploadIdLabel')}
            </label>
            <input
              id={`${baseId}-upload-id`}
              type="text"
              placeholder={t('uploadIdPlaceholder')}
              value={task.upload_id ?? ''}
              onChange={(event) => onChange({ upload_id: event.target.value })}
              className={MONO_INPUT_CLASS}
            />
          </div>
          <div className="sm:col-span-6 xl:col-span-4">
            <label htmlFor={`${baseId}-storage-key`} className={LABEL_CLASS}>
              {t('storageKeyLabel')}
            </label>
            <input
              id={`${baseId}-storage-key`}
              type="text"
              placeholder={t('storageKeyPlaceholder')}
              value={task.storage_key ?? ''}
              onChange={(event) => onChange({ storage_key: event.target.value })}
              className={MONO_INPUT_CLASS}
            />
          </div>
        </>
      )}

      {spec.acceptsOutputFormat && (
        <div className={outputFormatColumnSpan(spec)}>
          <label htmlFor={`${baseId}-fmt`} className={LABEL_CLASS}>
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
        <div className={filenameColumnSpan(spec)}>
          <label htmlFor={`${baseId}-filename`} className={LABEL_CLASS}>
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
        <div className="sm:col-span-7">
          <label htmlFor={`${baseId}-entries`} className={LABEL_CLASS}>
            {t('entriesLabel')}
          </label>
          <input
            id={`${baseId}-entries`}
            type="text"
            placeholder={t('entriesPlaceholder')}
            value={task.entries ?? ''}
            onChange={(event) => onChange({ entries: event.target.value })}
            className={MONO_INPUT_CLASS}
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
        <div className="sm:col-span-12">
          <label htmlFor={`${baseId}-opts`} className={LABEL_CLASS}>
            {t('optionsJsonLabel')}
          </label>
          <input
            id={`${baseId}-opts`}
            type="text"
            placeholder={t('optionsJsonPlaceholder', { sample: '{"quality": 85}' })}
            value={task.optionsJson}
            onChange={(event) => onChange({ optionsJson: event.target.value })}
            className={MONO_INPUT_CLASS}
          />
        </div>
      )}
    </>
  );
}

function TaskCardHeader({
  task,
  spec,
  index,
  total,
  onMoveUp,
  onMoveDown,
  onRemove,
  t,
}: Readonly<{
  task: BuilderTaskItem;
  spec: BuilderOperationSpec;
  index: number;
  total: number;
  onMoveUp: () => void;
  onMoveDown: () => void;
  onRemove: () => void;
  t: TaskCardT;
}>) {
  return (
    <div className="px-4 py-2.5 bg-sunken/60 border-b border-rule flex items-center justify-between gap-2">
      <div className="flex items-center gap-2 min-w-0 flex-1">
        <span className="inline-flex items-center px-2 py-0.5 rounded-xs bg-surface border border-rule text-xs font-semibold text-ink tabular-nums shrink-0">
          {t('stepNumber', { index: index + 1 })}
        </span>
        <span
          className={`inline-block min-w-0 truncate px-2 py-0.5 rounded-xs border text-[11px] font-medium leading-4 ${GROUP_BADGE_CLASS[spec.group]}`}
        >
          {t(`groups.${spec.group}`)}
        </span>
        <code className="hidden sm:inline font-mono text-xs text-ink-3 truncate shrink-0">
          {task.operation}
        </code>
      </div>

      <div className="flex items-center gap-1 shrink-0">
        <button
          type="button"
          disabled={index === 0}
          onClick={onMoveUp}
          aria-label={t('moveUp', { name: task.name })}
          className={HEADER_ICON_BTN_CLASS}
        >
          <ArrowUp aria-hidden="true" className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          disabled={index >= total - 1}
          onClick={onMoveDown}
          aria-label={t('moveDown', { name: task.name })}
          className={HEADER_ICON_BTN_CLASS}
        >
          <ArrowDown aria-hidden="true" className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          disabled={total <= 1}
          onClick={onRemove}
          aria-label={t('remove', { name: task.name })}
          className="min-w-[44px] min-h-[44px] md:min-w-8 md:min-h-8 inline-flex items-center justify-center rounded-xs border border-rule bg-surface text-ink-3 hover:text-danger hover:border-danger-edge hover:bg-danger-soft disabled:opacity-40 disabled:cursor-not-allowed transition-colors cursor-pointer"
        >
          <Trash2 aria-hidden="true" className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  );
}

function TaskCardDagControls({
  baseId,
  task,
  availableDependsOn,
  onChange,
  t,
}: Readonly<{
  baseId: string;
  task: BuilderTaskItem;
  availableDependsOn: readonly string[];
  onChange: (patch: Partial<BuilderTaskItem>) => void;
  t: TaskCardT;
}>) {
  const selectedDeps = task.depends_on ?? [];
  const selfName = task.name.trim();
  const uniqueDependsOn = Array.from(new Set(availableDependsOn)).filter((name) => name && name !== selfName);
  const toggleDep = (depName: string, checked: boolean) => {
    if (checked) {
      onChange({ depends_on: selectedDeps.includes(depName) ? selectedDeps : [...selectedDeps, depName] });
      return;
    }
    onChange({ depends_on: selectedDeps.filter((item) => item !== depName) });
  };

  return (
    <div className="border-t border-rule/70 pt-3 flex flex-col sm:flex-row sm:flex-wrap sm:items-center justify-between gap-2.5">
      <label
        htmlFor={`${baseId}-ignore-error`}
        className="min-h-[44px] md:min-h-[32px] inline-flex items-center gap-2 text-xs text-ink-2 cursor-pointer select-none"
      >
        <input
          id={`${baseId}-ignore-error`}
          type="checkbox"
          checked={Boolean(task.ignore_error)}
          onChange={(event) => onChange({ ignore_error: event.target.checked })}
          className="size-4 shrink-0 cursor-pointer"
        />
        <span>{t('ignoreErrorLabel')}</span>
      </label>

      {uniqueDependsOn.length > 0 && (
        <fieldset className="border-0 p-0 m-0 min-w-0 flex flex-wrap items-center gap-x-3 gap-y-1">
          <legend className="sr-only">{t('dependsOnLabel')}</legend>
          <span aria-hidden="true" className="text-xs font-medium text-ink-3 shrink-0">
            {t('dependsOnLabel')}
          </span>
          {uniqueDependsOn.map((depName) => {
            const depId = `${baseId}-dep-${depName}`;
            return (
              <label
                key={depName}
                htmlFor={depId}
                className="min-h-[44px] md:min-h-[32px] inline-flex items-center gap-1.5 text-xs font-mono text-ink-2 cursor-pointer select-none"
              >
                <input
                  id={depId}
                  type="checkbox"
                  checked={selectedDeps.includes(depName)}
                  onChange={(event) => toggleDep(depName, event.target.checked)}
                  className="size-4 shrink-0 cursor-pointer"
                />
                <span className="break-all">{depName}</span>
              </label>
            );
          })}
        </fieldset>
      )}
    </div>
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
    <div className="rounded-xs border border-rule bg-surface shadow-elev-1 overflow-hidden">
      <TaskCardHeader
        task={task}
        spec={spec}
        index={index}
        total={total}
        onMoveUp={onMoveUp}
        onMoveDown={onMoveDown}
        onRemove={onRemove}
        t={t}
      />

      <div className="p-4 space-y-3.5">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label htmlFor={`${baseId}-name`} className={LABEL_CLASS}>
              {t('nameLabel')}
            </label>
            <input
              id={`${baseId}-name`}
              type="text"
              value={task.name}
              onChange={(event) => onChange({ name: event.target.value })}
              className={MONO_INPUT_CLASS}
            />
          </div>
          <div>
            <label htmlFor={`${baseId}-op`} className={LABEL_CLASS}>
              {t('operationLabel')}
            </label>
            <select
              id={`${baseId}-op`}
              value={task.operation}
              onChange={(event) => onChange({ operation: event.target.value })}
              className={SELECT_CLASS}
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

        <div className="border-t border-rule/70 pt-3.5 grid grid-cols-1 sm:grid-cols-12 gap-3 items-end">
          {spec.needsUrl && (
            <div className={spec.acceptsFilename && !spec.acceptsOutputFormat ? 'sm:col-span-7' : 'sm:col-span-12'}>
              <label htmlFor={`${baseId}-url`} className={LABEL_CLASS}>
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
            <div className="sm:col-span-12">
              <label htmlFor={`${baseId}-file`} className={LABEL_CLASS}>
                {t('inlineContentLabel')}
              </label>
              <textarea
                id={`${baseId}-file`}
                rows={2}
                value={task.file}
                onChange={(event) => onChange({ file: event.target.value })}
                className={TEXTAREA_CLASS}
              />
            </div>
          )}

          {spec.acceptsInput && (
            <div className={inputColumnSpan(spec)}>
              <label htmlFor={`${baseId}-input`} className={LABEL_CLASS}>
                {t('inputLabel')}
              </label>
              {!spec.multiInput && availableInputs.length > 0 ? (
                <select
                  id={`${baseId}-input`}
                  value={task.input}
                  onChange={(event) => onChange({ input: event.target.value })}
                  className={SELECT_CLASS}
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
                  className={MONO_INPUT_CLASS}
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

        <TaskCardDagControls
          baseId={baseId}
          task={task}
          availableDependsOn={availableInputs}
          onChange={onChange}
          t={t}
        />
      </div>
    </div>
  );
}
