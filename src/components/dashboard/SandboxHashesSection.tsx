'use client';

import React, { useState } from 'react';
import { Loader2, Plus, Trash2 } from 'lucide-react';
import { useFormatter, useTranslations } from '#intl';
import type { SandboxHashEntry } from '@/lib/api-keys/sandbox-hashes';

const INPUT_CLASS =
  'mt-1 w-full min-h-[44px] px-3 rounded-sm bg-canvas border border-rule-strong text-base sm:text-sm text-ink';

export function SandboxHashesSection({
  hashes,
  maxEntries,
  creating,
  busyHashes,
  onRegister,
  onDelete,
}: Readonly<{
  hashes: readonly SandboxHashEntry[];
  maxEntries: number;
  creating: boolean;
  busyHashes: readonly string[];
  onRegister: (hash: string, label?: string) => Promise<boolean>;
  onDelete: (hash: string) => void;
}>) {
  const t = useTranslations('dashboard.integrations.sandboxHashes');
  const format = useFormatter();
  const [hash, setHash] = useState('');
  const [label, setLabel] = useState('');

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const cleaned = hash.trim();
    if (!cleaned) return;
    const ok = await onRegister(cleaned, label.trim() || undefined);
    if (ok) {
      setHash('');
      setLabel('');
    }
  };

  return (
    <section aria-label={t('heading')} className="border-t border-rule pt-6 space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h2 className="text-xl text-ink">{t('heading')}</h2>
          <p className="text-sm text-ink-2">{t('intro')}</p>
        </div>
        <span className="text-xs font-mono px-2.5 py-1 rounded-sm bg-sunken border border-rule text-ink-2 self-start sm:self-auto">
          {hashes.length} / {maxEntries}
        </span>
      </div>

      <form
        onSubmit={(event) => void handleSubmit(event)}
        className="p-4 rounded-md border border-rule bg-surface grid grid-cols-1 sm:grid-cols-[1.6fr_1fr_auto] gap-3 items-end"
      >
        <div>
          <label htmlFor="sandbox-hash-input" className="block text-xs font-medium text-ink-2">
            {t('hashLabel')}
          </label>
          <input
            id="sandbox-hash-input"
            type="text"
            required
            value={hash}
            onChange={(event) => setHash(event.target.value)}
            placeholder="d41d8cd98f00b204e9800998ecf8427e"
            className={`${INPUT_CLASS} font-mono`}
          />
        </div>
        <div>
          <label htmlFor="sandbox-hash-label-input" className="block text-xs font-medium text-ink-2">
            {t('labelField')}
          </label>
          <input
            id="sandbox-hash-label-input"
            type="text"
            value={label}
            onChange={(event) => setLabel(event.target.value)}
            placeholder={t('labelPlaceholder')}
            className={INPUT_CLASS}
          />
        </div>
        <button
          type="submit"
          disabled={creating}
          className="btn-primary min-h-[44px] px-4 rounded-sm text-sm font-semibold inline-flex items-center justify-center gap-2 disabled:opacity-60 cursor-pointer"
        >
          {creating ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />}
          <span>{t('add')}</span>
        </button>
      </form>

      {hashes.length === 0 ? (
        <p className="text-sm text-ink-3 py-6 px-4 border border-dashed border-rule rounded-sm">{t('empty')}</p>
      ) : (
        <div className="overflow-x-auto max-w-full">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-rule text-ink-3 text-xs">
                <th className="pb-3 pr-4 font-medium">{t('columns.hash')}</th>
                <th className="pb-3 pr-4 font-medium">{t('columns.algorithm')}</th>
                <th className="pb-3 pr-4 font-medium">{t('columns.label')}</th>
                <th className="pb-3 pr-4 font-medium">{t('columns.created')}</th>
                <th className="pb-3 font-medium text-right">{t('columns.actions')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-rule">
              {hashes.map((entry) => {
                const busy = busyHashes.includes(entry.hash);
                return (
                  <tr key={entry.hash} className="hover:bg-sunken/50">
                    <td className="py-3 pr-4 font-mono text-xs text-ink break-all">{entry.hash}</td>
                    <td className="py-3 pr-4 text-xs text-ink-2 uppercase whitespace-nowrap">{entry.algorithm}</td>
                    <td className="py-3 pr-4 text-xs text-ink-2">{entry.label ?? '—'}</td>
                    <td className="py-3 pr-4 text-xs text-ink-2 whitespace-nowrap">
                      {format.dateTime(new Date(entry.createdAt), { dateStyle: 'medium' })}
                    </td>
                    <td className="py-3 text-right whitespace-nowrap">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => onDelete(entry.hash)}
                        aria-label={t('deleteLabel', { hash: entry.hash })}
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
  );
}
