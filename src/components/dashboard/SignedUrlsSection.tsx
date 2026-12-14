'use client';

import React, { useState } from 'react';
import { Check, Copy, Loader2, Plus, Trash2, X } from 'lucide-react';
import { useTranslations } from '#intl';
import type { CreatedSignedUrlBanner } from '@/hooks/useDashboardIntegrations';
import { useCopyFeedback } from '@/hooks/useCopyFeedback';
import type { CreateSignedUrlBaseInput, PublicSignedUrlBase } from '@/lib/signed-urls/store';

const INPUT_CLASS =
  'mt-1 w-full min-h-[44px] px-3 rounded-sm bg-canvas border border-rule-strong text-base sm:text-sm text-ink';

export function SignedUrlsSection({
  signedUrls,
  creating,
  busyIds,
  createdBanner,
  onDismissBanner,
  onCreate,
  onDelete,
}: Readonly<{
  signedUrls: readonly PublicSignedUrlBase[];
  creating: boolean;
  busyIds: readonly string[];
  createdBanner: CreatedSignedUrlBanner | null;
  onDismissBanner: () => void;
  onCreate: (input: CreateSignedUrlBaseInput) => Promise<boolean>;
  onDelete: (id: string) => void;
}>) {
  const t = useTranslations('dashboard.integrations.signedUrls');
  const { copiedKey, copyText } = useCopyFeedback(2000);
  const [showForm, setShowForm] = useState(false);
  const [name, setName] = useState('');
  const [maxCacheTtlSeconds, setMaxCacheTtlSeconds] = useState(3600);
  const [allowedOps, setAllowedOps] = useState('');

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!name.trim()) return;
    const ops = allowedOps
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
    const ok = await onCreate({
      name: name.trim(),
      maxCacheTtlSeconds: Math.min(86400, Math.max(1, Math.round(maxCacheTtlSeconds))),
      ...(ops.length > 0 ? { allowedOperations: ops } : {}),
    });
    if (ok) {
      setName('');
      setAllowedOps('');
      setShowForm(false);
    }
  };

  return (
    <section aria-label={t('heading')} className="border-t border-rule pt-6 space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-xl text-ink">{t('heading')}</h2>
          <p className="text-sm text-ink-2">{t('intro')}</p>
        </div>
        <button
          type="button"
          onClick={() => setShowForm((open) => !open)}
          className="btn-primary min-h-[44px] inline-flex items-center gap-2 px-4 rounded-sm text-sm font-semibold self-start sm:self-auto cursor-pointer"
        >
          <Plus className="w-4 h-4" />
          <span>{t('add')}</span>
        </button>
      </div>

      {createdBanner && (
        <div className="p-4 rounded-md bg-success-soft border border-success-edge/40 space-y-3">
          <div className="flex items-start justify-between gap-2">
            <div>
              <p className="text-sm font-semibold text-ink">{t('createdHeading', { name: createdBanner.name })}</p>
              <p className="text-xs text-ink-2 mt-0.5">{t('secretOnce')}</p>
            </div>
            <button
              type="button"
              onClick={onDismissBanner}
              aria-label={t('dismissBanner')}
              className="min-w-[44px] min-h-[44px] inline-flex items-center justify-center rounded-sm text-ink-2 hover:bg-surface/60"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
          <div className="space-y-2">
            <div className="flex flex-col sm:flex-row gap-2">
              <input
                type="text"
                readOnly
                value={createdBanner.baseUrl}
                aria-label={t('baseUrlLabel')}
                className="min-h-[44px] font-mono text-xs px-3 rounded-sm bg-surface border border-rule-strong text-ink flex-1 select-all"
              />
              <button
                type="button"
                onClick={() => void copyText(createdBanner.baseUrl, 'signed-url-base')}
                className="min-h-[44px] px-4 rounded-sm border border-rule bg-surface text-sm font-semibold inline-flex items-center justify-center gap-2 shrink-0 cursor-pointer"
              >
                {copiedKey === 'signed-url-base' ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
                <span>{copiedKey === 'signed-url-base' ? t('copied') : t('copyUrl')}</span>
              </button>
            </div>
            <div className="flex flex-col sm:flex-row gap-2">
              <input
                type="text"
                readOnly
                value={createdBanner.signingSecret}
                aria-label={t('secretFieldLabel')}
                className="min-h-[44px] font-mono text-xs px-3 rounded-sm bg-surface border border-rule-strong text-ink flex-1 select-all"
              />
              <button
                type="button"
                onClick={() => void copyText(createdBanner.signingSecret, 'signed-url-secret')}
                className="btn-primary min-h-[44px] px-4 rounded-sm text-sm font-semibold inline-flex items-center justify-center gap-2 shrink-0 cursor-pointer"
              >
                {copiedKey === 'signed-url-secret' ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
                <span>{copiedKey === 'signed-url-secret' ? t('copied') : t('copySecret')}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {showForm && (
        <form
          onSubmit={(event) => void handleSubmit(event)}
          className="p-4 rounded-md border border-rule bg-surface space-y-4"
        >
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div>
              <label htmlFor="signed-url-name" className="block text-xs font-medium text-ink-2">
                {t('nameLabel')}
              </label>
              <input
                id="signed-url-name"
                type="text"
                required
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder={t('namePlaceholder')}
                className={INPUT_CLASS}
              />
            </div>
            <div>
              <label htmlFor="signed-url-ttl" className="block text-xs font-medium text-ink-2">
                {t('cacheTtlLabel')}
              </label>
              <input
                id="signed-url-ttl"
                type="number"
                min={1}
                max={86400}
                value={maxCacheTtlSeconds}
                onChange={(event) => setMaxCacheTtlSeconds(Number(event.target.value) || 3600)}
                className={INPUT_CLASS}
              />
            </div>
            <div>
              <label htmlFor="signed-url-ops" className="block text-xs font-medium text-ink-2">
                {t('allowedOpsLabel')}
              </label>
              <input
                id="signed-url-ops"
                type="text"
                placeholder={t('allowedOpsPlaceholder')}
                value={allowedOps}
                onChange={(event) => setAllowedOps(event.target.value)}
                className={INPUT_CLASS}
              />
            </div>
          </div>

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
              onClick={() => setShowForm(false)}
              className="min-h-[44px] px-4 rounded-sm border border-rule text-sm font-medium text-ink hover:bg-sunken cursor-pointer"
            >
              {t('cancel')}
            </button>
          </div>
        </form>
      )}

      {signedUrls.length === 0 ? (
        <p className="text-sm text-ink-3 py-6 px-4 border border-dashed border-rule rounded-sm">{t('empty')}</p>
      ) : (
        <div className="overflow-x-auto max-w-full">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-rule text-ink-3 text-xs">
                <th className="pb-3 pr-4 font-medium">{t('columns.name')}</th>
                <th className="pb-3 pr-4 font-medium">{t('columns.basePath')}</th>
                <th className="pb-3 pr-4 font-medium">{t('columns.cacheTtl')}</th>
                <th className="pb-3 font-medium text-right">{t('columns.actions')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-rule">
              {signedUrls.map((item) => {
                const busy = busyIds.includes(item.id);
                return (
                  <tr key={item.id} className="hover:bg-sunken/50">
                    <td className="py-3 pr-4 font-semibold text-ink">{item.name}</td>
                    <td className="py-3 pr-4 font-mono text-xs text-ink-2 break-all">
                      {`/api/v1/signed-urls/${item.id}/run`}
                    </td>
                    <td className="py-3 pr-4 text-xs text-ink-2 whitespace-nowrap">
                      {t('cacheTtlValue', { seconds: item.maxCacheTtlSeconds })}
                    </td>
                    <td className="py-3 text-right whitespace-nowrap">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => onDelete(item.id)}
                        aria-label={t('deleteLabel', { name: item.name })}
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
