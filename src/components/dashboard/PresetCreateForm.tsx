'use client';

import React, { useState } from 'react';
import { Loader2, Plus } from 'lucide-react';
import { useTranslations } from '#intl';
import type { NamedTaskMap } from '@/lib/jobs/named-tasks';
import type { PresetCreateInput, PresetKind } from '@/lib/presets/types';

const FIELD_CLASS =
  'mt-1 w-full min-h-[44px] px-3 rounded-sm bg-canvas border border-rule-strong text-base sm:text-sm text-ink';

export const DEFAULT_TASKS_JSON = JSON.stringify(
  {
    'convert-step': { operation: 'convert', input: 'import', output_format: 'pdf' },
  },
  null,
  2
);

export function PresetCreateForm({
  creating,
  onCreate,
  onCancel,
}: Readonly<{
  creating: boolean;
  onCreate: (input: PresetCreateInput) => Promise<boolean>;
  onCancel: () => void;
}>) {
  const t = useTranslations('dashboard.automation.presets.form');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [kind, setKind] = useState<PresetKind>('convert');
  const [sourceFormat, setSourceFormat] = useState('');
  const [targetFormat, setTargetFormat] = useState('pdf');
  const [tasksJson, setTasksJson] = useState(DEFAULT_TASKS_JSON);
  const [localError, setLocalError] = useState<string | null>(null);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setLocalError(null);
    const trimmedName = name.trim();
    if (!trimmedName) {
      setLocalError(t('nameRequired'));
      return;
    }

    if (kind === 'convert') {
      const target = targetFormat.trim().toLowerCase();
      if (!target) {
        setLocalError(t('targetRequired'));
        return;
      }
      const ok = await onCreate({
        name: trimmedName,
        ...(description.trim() ? { description: description.trim() } : {}),
        kind: 'convert',
        ...(sourceFormat.trim() ? { sourceFormat: sourceFormat.trim().toLowerCase() } : {}),
        targetFormat: target,
      });
      if (ok) onCancel();
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(tasksJson);
    } catch {
      setLocalError(t('invalidJson'));
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      setLocalError(t('invalidTasksObject'));
      return;
    }
    const ok = await onCreate({
      name: trimmedName,
      ...(description.trim() ? { description: description.trim() } : {}),
      kind: 'tasks',
      tasks: parsed as NamedTaskMap,
    });
    if (ok) onCancel();
  };

  return (
    <form
      onSubmit={(event) => void handleSubmit(event)}
      className="p-4 rounded-md border border-rule bg-surface space-y-4 mb-4"
    >
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label htmlFor="preset-name-input" className="block text-xs font-medium text-ink-2">
            {t('nameLabel')}
          </label>
          <input
            id="preset-name-input"
            type="text"
            required
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder={t('namePlaceholder')}
            className={FIELD_CLASS}
          />
        </div>
        <div>
          <label htmlFor="preset-kind-select" className="block text-xs font-medium text-ink-2">
            {t('kindLabel')}
          </label>
          <select
            id="preset-kind-select"
            value={kind}
            onChange={(event) => setKind(event.target.value === 'tasks' ? 'tasks' : 'convert')}
            className={`${FIELD_CLASS} select-chevron pr-9 cursor-pointer`}
          >
            <option value="convert">{t('kindConvert')}</option>
            <option value="tasks">{t('kindTasks')}</option>
          </select>
        </div>
      </div>

      <div>
        <label htmlFor="preset-desc-input" className="block text-xs font-medium text-ink-2">
          {t('descriptionLabel')}
        </label>
        <input
          id="preset-desc-input"
          type="text"
          value={description}
          onChange={(event) => setDescription(event.target.value)}
          className={FIELD_CLASS}
        />
      </div>

      {kind === 'convert' ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label htmlFor="preset-src-input" className="block text-xs font-medium text-ink-2">
              {t('sourceFormatLabel')}
            </label>
            <input
              id="preset-src-input"
              type="text"
              value={sourceFormat}
              onChange={(event) => setSourceFormat(event.target.value)}
              placeholder={t('sourceFormatPlaceholder')}
              className={FIELD_CLASS}
            />
          </div>
          <div>
            <label htmlFor="preset-tgt-input" className="block text-xs font-medium text-ink-2">
              {t('targetFormatLabel')}
            </label>
            <input
              id="preset-tgt-input"
              type="text"
              required
              value={targetFormat}
              onChange={(event) => setTargetFormat(event.target.value)}
              placeholder={t('targetFormatPlaceholder')}
              className={FIELD_CLASS}
            />
          </div>
        </div>
      ) : (
        <div>
          <label htmlFor="preset-tasks-textarea" className="block text-xs font-medium text-ink-2">
            {t('tasksJsonLabel')}
          </label>
          <textarea
            id="preset-tasks-textarea"
            rows={5}
            value={tasksJson}
            onChange={(event) => setTasksJson(event.target.value)}
            className="mt-1 w-full p-3 rounded-sm bg-canvas border border-rule-strong font-mono text-xs text-ink"
          />
        </div>
      )}

      {localError && (
        <p role="alert" className="text-sm text-danger">
          {localError}
        </p>
      )}

      <div className="flex flex-wrap gap-2">
        <button
          type="submit"
          disabled={creating}
          className="btn-primary min-h-[44px] px-4 rounded-sm text-sm font-semibold inline-flex items-center gap-2 disabled:opacity-60 cursor-pointer"
        >
          {creating ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />}
          <span>{t('save')}</span>
        </button>
        <button
          type="button"
          onClick={onCancel}
          className="min-h-[44px] px-4 rounded-sm border border-rule text-sm font-medium text-ink hover:bg-sunken cursor-pointer"
        >
          {t('cancel')}
        </button>
      </div>
    </form>
  );
}
