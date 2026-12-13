'use client';

import React, { useState } from 'react';
import { Loader2, Pause, Play, Plus, RefreshCw, Trash2, X } from 'lucide-react';
import { useFormatter, useTranslations } from '#intl';
import type { PollFeedback } from '@/hooks/useDashboardAutomation';
import type { PresetCreateInput, PresetRecord } from '@/lib/presets/types';
import type { CredentialSummary } from '@/lib/storage/credentials-vault';
import type { PublicWatchedSourceRecord, WatchedSourceCreateInput } from '@/lib/watched-sources/types';
import { PresetCreateForm } from './PresetCreateForm';
import { WatchedSourceCreateForm } from './WatchedSourceCreateForm';

export interface AutomationPanelProps {
  presets: readonly PresetRecord[];
  watchedSources: readonly PublicWatchedSourceRecord[];
  credentials: readonly CredentialSummary[];
  loading: boolean;
  creatingPreset: boolean;
  creatingWatch: boolean;
  busyPresetIds: readonly string[];
  busyWatchIds: readonly string[];
  pollFeedback: PollFeedback | null;
  onDismissPollFeedback: () => void;
  onRefresh: () => void;
  onCreatePreset: (input: PresetCreateInput) => Promise<boolean>;
  onDeletePreset: (id: string) => void;
  onCreateWatchedSource: (input: WatchedSourceCreateInput) => Promise<boolean>;
  onToggleWatchedSource: (id: string, enabled: boolean) => void;
  onPollWatchedSource: (id: string) => void;
  onDeleteWatchedSource: (id: string) => void;
}

export function AutomationPanel({
  presets,
  watchedSources,
  credentials,
  loading,
  creatingPreset,
  creatingWatch,
  busyPresetIds,
  busyWatchIds,
  pollFeedback,
  onDismissPollFeedback,
  onRefresh,
  onCreatePreset,
  onDeletePreset,
  onCreateWatchedSource,
  onToggleWatchedSource,
  onPollWatchedSource,
  onDeleteWatchedSource,
}: Readonly<AutomationPanelProps>) {
  const t = useTranslations('dashboard.automation');
  const format = useFormatter();
  const [showPresetForm, setShowPresetForm] = useState(false);
  const [showWatchForm, setShowWatchForm] = useState(false);

  return (
    <div
      id="dashboard-panel-automation"
      role="tabpanel"
      aria-labelledby="dashboard-tab-automation"
      className="space-y-8"
    >
      <section aria-label={t('presets.heading')} className="border-t border-rule pt-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-5">
          <div>
            <h2 className="text-xl text-ink">{t('presets.heading')}</h2>
            <p className="text-sm text-ink-2">{t('presets.intro')}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={onRefresh}
              disabled={loading}
              className="min-h-[44px] inline-flex items-center gap-2 px-4 rounded-sm border border-rule text-xs font-semibold hover:bg-sunken cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              <span>{t('refresh')}</span>
            </button>
            <button
              type="button"
              onClick={() => setShowPresetForm((open) => !open)}
              className="btn-primary min-h-[44px] inline-flex items-center gap-2 px-4 rounded-sm text-sm font-semibold cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              <span>{t('presets.add')}</span>
            </button>
          </div>
        </div>

        {showPresetForm && (
          <PresetCreateForm
            creating={creatingPreset}
            onCreate={onCreatePreset}
            onCancel={() => setShowPresetForm(false)}
          />
        )}

        {presets.length === 0 ? (
          <p className="text-sm text-ink-3 py-6 px-4 border border-dashed border-rule rounded-sm">
            {t('presets.empty')}
          </p>
        ) : (
          <div className="overflow-x-auto max-w-full">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-rule text-ink-3 text-xs">
                  <th className="pb-3 pr-4 font-medium">{t('presets.columns.name')}</th>
                  <th className="pb-3 pr-4 font-medium">{t('presets.columns.kind')}</th>
                  <th className="pb-3 pr-4 font-medium">{t('presets.columns.spec')}</th>
                  <th className="pb-3 font-medium text-right">{t('presets.columns.actions')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-rule">
                {presets.map((preset) => {
                  const busy = busyPresetIds.includes(preset.id);
                  const specLabel =
                    preset.kind === 'convert'
                      ? `${preset.sourceFormat ? `${preset.sourceFormat.toUpperCase()} → ` : ''}${(preset.targetFormat ?? '').toUpperCase()}`
                      : t('presets.taskCount', { count: Object.keys(preset.tasks ?? {}).length });
                  return (
                    <tr key={preset.id} className="hover:bg-sunken/50">
                      <td className="py-3 pr-4">
                        <div className="font-semibold text-ink">{preset.name}</div>
                        <div className="font-mono text-xs text-ink-3">{preset.id}</div>
                      </td>
                      <td className="py-3 pr-4 text-xs text-ink-2 whitespace-nowrap">{preset.kind}</td>
                      <td className="py-3 pr-4 text-xs text-ink-2 whitespace-nowrap">{specLabel}</td>
                      <td className="py-3 text-right whitespace-nowrap">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => onDeletePreset(preset.id)}
                          aria-label={t('presets.deleteLabel', { name: preset.name })}
                          className="min-w-[44px] min-h-[44px] inline-flex items-center justify-center rounded-sm border border-rule text-ink-3 hover:text-danger hover:bg-danger-soft disabled:opacity-50 cursor-pointer"
                        >
                          {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Trash2 className="w-4 h-4" />}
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

      <section aria-label={t('watchedSources.heading')} className="border-t border-rule pt-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-5">
          <div>
            <h2 className="text-xl text-ink">{t('watchedSources.heading')}</h2>
            <p className="text-sm text-ink-2">{t('watchedSources.intro')}</p>
          </div>
          <button
            type="button"
            onClick={() => setShowWatchForm((open) => !open)}
            className="btn-primary min-h-[44px] inline-flex items-center gap-2 px-4 rounded-sm text-sm font-semibold self-start sm:self-auto cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            <span>{t('watchedSources.add')}</span>
          </button>
        </div>

        {pollFeedback && (
          <div className="mb-4 pl-4 pr-2 py-2.5 rounded-md bg-accent-soft border border-accent-edge text-xs text-accent-ink flex items-center justify-between gap-2">
            <output aria-live="polite" className="block min-w-0">
              {t('watchedSources.pollSummary', {
                discovered: pollFeedback.result.discovered,
                triggered: pollFeedback.result.triggeredJobIds.length,
                skipped: pollFeedback.result.skipped,
              })}
            </output>
            <button
              type="button"
              onClick={onDismissPollFeedback}
              aria-label={t('watchedSources.dismissFeedback')}
              className="min-w-[44px] min-h-[44px] inline-flex items-center justify-center rounded-sm hover:bg-accent-soft"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {showWatchForm && (
          <WatchedSourceCreateForm
            credentials={credentials}
            presets={presets}
            creating={creatingWatch}
            onCreate={onCreateWatchedSource}
            onCancel={() => setShowWatchForm(false)}
          />
        )}

        {watchedSources.length === 0 ? (
          <p className="text-sm text-ink-3 py-6 px-4 border border-dashed border-rule rounded-sm">
            {t('watchedSources.empty')}
          </p>
        ) : (
          <div className="overflow-x-auto max-w-full">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-rule text-ink-3 text-xs">
                  <th className="pb-3 pr-4 font-medium">{t('watchedSources.columns.name')}</th>
                  <th className="pb-3 pr-4 font-medium">{t('watchedSources.columns.prefix')}</th>
                  <th className="pb-3 pr-4 font-medium">{t('watchedSources.columns.status')}</th>
                  <th className="pb-3 pr-4 font-medium">{t('watchedSources.columns.lastPoll')}</th>
                  <th className="pb-3 font-medium text-right">{t('watchedSources.columns.actions')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-rule">
                {watchedSources.map((watch) => {
                  const busy = busyWatchIds.includes(watch.id);
                  return (
                    <tr key={watch.id} className="hover:bg-sunken/50">
                      <td className="py-3 pr-4">
                        <div className="font-semibold text-ink">{watch.name}</div>
                        <div className="font-mono text-xs text-ink-3">{watch.id}</div>
                      </td>
                      <td className="py-3 pr-4 font-mono text-xs text-ink-2 break-all">
                        {watch.source.prefix} → {watch.destination.prefix}
                      </td>
                      <td className="py-3 pr-4 whitespace-nowrap">
                        <span
                          className={`inline-flex items-center px-2 py-0.5 rounded-sm text-xs font-medium border ${
                            watch.enabled
                              ? 'bg-success-soft text-success border-success-edge'
                              : 'bg-sunken text-ink-2 border-rule'
                          }`}
                        >
                          {watch.enabled ? t('watchedSources.active') : t('watchedSources.paused')}
                        </span>
                      </td>
                      <td className="py-3 pr-4 text-xs text-ink-2 whitespace-nowrap">
                        {watch.lastPolledAt
                          ? format.dateTime(new Date(watch.lastPolledAt), {
                              dateStyle: 'medium',
                              timeStyle: 'short',
                            })
                          : t('watchedSources.neverPolled')}
                      </td>
                      <td className="py-3 text-right whitespace-nowrap">
                        <div className="inline-flex items-center justify-end gap-1.5">
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => onToggleWatchedSource(watch.id, !watch.enabled)}
                            aria-label={t(watch.enabled ? 'watchedSources.pauseLabel' : 'watchedSources.resumeLabel', {
                              name: watch.name,
                            })}
                            className="min-w-[44px] min-h-[44px] inline-flex items-center justify-center rounded-sm border border-rule text-ink-2 hover:bg-sunken disabled:opacity-50 cursor-pointer"
                          >
                            {watch.enabled ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4" />}
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => onPollWatchedSource(watch.id)}
                            className="btn-primary min-h-[44px] inline-flex items-center gap-1.5 px-3 rounded-sm text-xs font-semibold disabled:opacity-50 cursor-pointer"
                          >
                            {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
                            <span>{t('watchedSources.pollNow')}</span>
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => onDeleteWatchedSource(watch.id)}
                            aria-label={t('watchedSources.deleteLabel', { name: watch.name })}
                            className="min-w-[44px] min-h-[44px] inline-flex items-center justify-center rounded-sm border border-rule text-ink-3 hover:text-danger hover:bg-danger-soft disabled:opacity-50 cursor-pointer"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
