'use client';

import React, { useState } from 'react';
import { Loader2, Plus } from 'lucide-react';
import { useTranslations } from '#intl';
import type { PresetRecord } from '@/lib/presets/types';
import type { CredentialSummary } from '@/lib/storage/credentials-vault';
import {
  DEFAULT_POLL_INTERVAL_SECONDS,
  LISTABLE_STORAGE_PROVIDERS,
  type WatchedSourceAction,
  type WatchedSourceCreateInput,
} from '@/lib/watched-sources/types';

const FIELD_CLASS =
  'mt-1 w-full min-h-[44px] px-3 rounded-sm bg-canvas border border-rule-strong text-base sm:text-sm text-ink';
const SELECT_FIELD_CLASS = `${FIELD_CLASS} select-chevron pr-9 cursor-pointer`;

interface ActionSectionProps {
  actionMode: 'format' | 'preset';
  effectivePreset: string;
  targetFormat: string;
  presets: readonly PresetRecord[];
  onModeChange: (mode: 'format' | 'preset') => void;
  onPresetChange: (id: string) => void;
  onTargetFormatChange: (fmt: string) => void;
  t: ReturnType<typeof useTranslations<'dashboard.automation.watchedSources.form'>>;
}

function WatchedSourceActionSection({
  actionMode,
  effectivePreset,
  targetFormat,
  presets,
  onModeChange,
  onPresetChange,
  onTargetFormatChange,
  t,
}: Readonly<ActionSectionProps>) {
  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
      <div>
        <label htmlFor="watch-action-mode" className="block text-xs font-medium text-ink-2">
          {t('actionModeLabel')}
        </label>
        <select
          id="watch-action-mode"
          value={actionMode}
          onChange={(event) => onModeChange(event.target.value === 'preset' ? 'preset' : 'format')}
          className={SELECT_FIELD_CLASS}
        >
          <option value="preset" disabled={presets.length === 0}>
            {t('actionPreset')}
          </option>
          <option value="format">{t('actionFormat')}</option>
        </select>
      </div>

      <div>
        {actionMode === 'preset' ? (
          <>
            <label htmlFor="watch-preset-select" className="block text-xs font-medium text-ink-2">
              {t('presetLabel')}
            </label>
            <select
              id="watch-preset-select"
              value={effectivePreset}
              onChange={(event) => onPresetChange(event.target.value)}
              className={SELECT_FIELD_CLASS}
            >
              {presets.map((preset) => (
                <option key={preset.id} value={preset.id}>
                  {preset.name}
                </option>
              ))}
            </select>
          </>
        ) : (
          <>
            <label htmlFor="watch-target-format" className="block text-xs font-medium text-ink-2">
              {t('targetFormatLabel')}
            </label>
            <input
              id="watch-target-format"
              type="text"
              value={targetFormat}
              onChange={(event) => onTargetFormatChange(event.target.value)}
              className={FIELD_CLASS}
            />
          </>
        )}
      </div>
    </div>
  );
}

interface DestinationFieldsProps {
  effectiveDestCred: string;
  destPrefix: string;
  listableCredentials: readonly CredentialSummary[];
  onDestCredChange: (id: string) => void;
  onDestPrefixChange: (prefix: string) => void;
  t: ReturnType<typeof useTranslations<'dashboard.automation.watchedSources.form'>>;
}

function WatchedSourceDestinationFields({
  effectiveDestCred,
  destPrefix,
  listableCredentials,
  onDestCredChange,
  onDestPrefixChange,
  t,
}: Readonly<DestinationFieldsProps>) {
  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
      <div>
        <label htmlFor="watch-dest-cred" className="block text-xs font-medium text-ink-2">
          {t('destCredentialLabel')}
        </label>
        <select
          id="watch-dest-cred"
          value={effectiveDestCred}
          onChange={(event) => onDestCredChange(event.target.value)}
          className={SELECT_FIELD_CLASS}
        >
          {listableCredentials.map((cred) => (
            <option key={cred.id} value={cred.id}>
              {cred.name ? `${cred.name} (${cred.providerType})` : `${cred.providerType} · ${cred.id}`}
            </option>
          ))}
        </select>
      </div>
      <div>
        <label htmlFor="watch-dest-prefix" className="block text-xs font-medium text-ink-2">
          {t('destPrefixLabel')}
        </label>
        <input
          id="watch-dest-prefix"
          type="text"
          value={destPrefix}
          onChange={(event) => onDestPrefixChange(event.target.value)}
          className={FIELD_CLASS}
        />
      </div>
    </div>
  );
}

export function WatchedSourceCreateForm({
  credentials,
  presets,
  creating,
  onCreate,
  onCancel,
}: Readonly<{
  credentials: readonly CredentialSummary[];
  presets: readonly PresetRecord[];
  creating: boolean;
  onCreate: (input: WatchedSourceCreateInput) => Promise<boolean>;
  onCancel: () => void;
}>) {
  const t = useTranslations('dashboard.automation.watchedSources.form');
  const listableCredentials = credentials.filter((item) => LISTABLE_STORAGE_PROVIDERS.has(item.providerType));
  const [name, setName] = useState('');
  const [sourceCredId, setSourceCredId] = useState(listableCredentials[0]?.id ?? '');
  const [sourcePrefix, setSourcePrefix] = useState('incoming/');
  const [includeExtensions, setIncludeExtensions] = useState('');
  const [excludePrefix, setExcludePrefix] = useState('');
  const [actionMode, setActionMode] = useState<'format' | 'preset'>(presets.length > 0 ? 'preset' : 'format');
  const [presetId, setPresetId] = useState(presets[0]?.id ?? '');
  const [targetFormat, setTargetFormat] = useState('pdf');
  const [destCredId, setDestCredId] = useState(listableCredentials[0]?.id ?? '');
  const [destPrefix, setDestPrefix] = useState('converted/');
  const [pollIntervalSeconds, setPollIntervalSeconds] = useState(DEFAULT_POLL_INTERVAL_SECONDS);
  const [seedExisting, setSeedExisting] = useState(true);
  const [enabled, setEnabled] = useState(true);
  const [localError, setLocalError] = useState<string | null>(null);

  const effectiveSourceCred = sourceCredId || listableCredentials[0]?.id || '';
  const effectiveDestCred = destCredId || listableCredentials[0]?.id || '';
  const effectivePreset = presetId || presets[0]?.id || '';

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setLocalError(null);
    if (!name.trim() || !effectiveSourceCred || !effectiveDestCred) {
      setLocalError(t('missingRequired'));
      return;
    }

    let action: WatchedSourceAction;
    if (actionMode === 'preset') {
      if (!effectivePreset) {
        setLocalError(t('presetRequired'));
        return;
      }
      action = { presetId: effectivePreset };
    } else {
      const target = targetFormat.trim().toLowerCase();
      if (!target) {
        setLocalError(t('targetRequired'));
        return;
      }
      action = { targetFormat: target };
    }

    const extensions = includeExtensions
      .split(',')
      .map((ext) => ext.trim().replace(/^\./, '').toLowerCase())
      .filter(Boolean);

    const ok = await onCreate({
      name: name.trim(),
      enabled,
      seedExisting,
      source: {
        credentialId: effectiveSourceCred,
        prefix: sourcePrefix.trim(),
        ...(extensions.length > 0 ? { includeExtensions: extensions } : {}),
        ...(excludePrefix.trim() ? { excludePrefix: excludePrefix.trim() } : {}),
      },
      action,
      destination: {
        credentialId: effectiveDestCred,
        prefix: destPrefix.trim(),
      },
      pollIntervalSeconds: Math.min(86400, Math.max(60, Math.round(pollIntervalSeconds))),
    });
    if (ok) onCancel();
  };

  return (
    <form
      onSubmit={(event) => void handleSubmit(event)}
      className="p-4 rounded-md border border-rule bg-surface space-y-4 mb-4"
    >
      {listableCredentials.length === 0 && (
        <p className="text-xs text-warning bg-warning-soft border border-warning-edge rounded-sm px-3 py-2">
          {t('noCredentialsHint')}
        </p>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label htmlFor="watch-name-input" className="block text-xs font-medium text-ink-2">
            {t('nameLabel')}
          </label>
          <input
            id="watch-name-input"
            type="text"
            required
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder={t('namePlaceholder')}
            className={FIELD_CLASS}
          />
        </div>
        <div>
          <label htmlFor="watch-interval-input" className="block text-xs font-medium text-ink-2">
            {t('intervalLabel')}
          </label>
          <input
            id="watch-interval-input"
            type="number"
            min={60}
            max={86400}
            value={pollIntervalSeconds}
            onChange={(event) => setPollIntervalSeconds(Number(event.target.value) || 300)}
            className={FIELD_CLASS}
          />
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label htmlFor="watch-source-cred" className="block text-xs font-medium text-ink-2">
            {t('sourceCredentialLabel')}
          </label>
          <select
            id="watch-source-cred"
            value={effectiveSourceCred}
            onChange={(event) => setSourceCredId(event.target.value)}
            className={SELECT_FIELD_CLASS}
          >
            {listableCredentials.map((cred) => (
              <option key={cred.id} value={cred.id}>
                {cred.name ? `${cred.name} (${cred.providerType})` : `${cred.providerType} · ${cred.id}`}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="watch-source-prefix" className="block text-xs font-medium text-ink-2">
            {t('sourcePrefixLabel')}
          </label>
          <input
            id="watch-source-prefix"
            type="text"
            value={sourcePrefix}
            onChange={(event) => setSourcePrefix(event.target.value)}
            className={FIELD_CLASS}
          />
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label htmlFor="watch-include-exts" className="block text-xs font-medium text-ink-2">
            {t('includeExtensionsLabel')}
          </label>
          <input
            id="watch-include-exts"
            type="text"
            placeholder={t('includeExtensionsPlaceholder')}
            value={includeExtensions}
            onChange={(event) => setIncludeExtensions(event.target.value)}
            className={FIELD_CLASS}
          />
        </div>
        <div>
          <label htmlFor="watch-exclude-prefix" className="block text-xs font-medium text-ink-2">
            {t('excludePrefixLabel')}
          </label>
          <input
            id="watch-exclude-prefix"
            type="text"
            placeholder={t('excludePrefixPlaceholder')}
            value={excludePrefix}
            onChange={(event) => setExcludePrefix(event.target.value)}
            className={FIELD_CLASS}
          />
        </div>
      </div>

      <WatchedSourceActionSection
        actionMode={actionMode}
        effectivePreset={effectivePreset}
        targetFormat={targetFormat}
        presets={presets}
        onModeChange={setActionMode}
        onPresetChange={setPresetId}
        onTargetFormatChange={setTargetFormat}
        t={t}
      />

      <WatchedSourceDestinationFields
        effectiveDestCred={effectiveDestCred}
        destPrefix={destPrefix}
        listableCredentials={listableCredentials}
        onDestCredChange={setDestCredId}
        onDestPrefixChange={setDestPrefix}
        t={t}
      />

      <div className="flex flex-wrap gap-6">
        <label className="min-h-[44px] inline-flex items-center gap-2 text-sm text-ink cursor-pointer">
          <input
            type="checkbox"
            checked={seedExisting}
            onChange={(event) => setSeedExisting(event.target.checked)}
            className="size-4"
          />
          <span>{t('seedExistingLabel')}</span>
        </label>
        <label className="min-h-[44px] inline-flex items-center gap-2 text-sm text-ink cursor-pointer">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(event) => setEnabled(event.target.checked)}
            className="size-4"
          />
          <span>{t('enabledLabel')}</span>
        </label>
      </div>

      {localError && (
        <p role="alert" className="text-sm text-danger">
          {localError}
        </p>
      )}

      <div className="flex flex-wrap gap-2">
        <button
          type="submit"
          disabled={creating || listableCredentials.length === 0}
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
