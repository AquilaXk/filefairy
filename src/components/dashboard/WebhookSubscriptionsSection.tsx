'use client';

import React, { useState } from 'react';
import { useFormatter, useTranslations } from '#intl';
import { Check, Copy, Loader2, Pause, Play, Plus, Send, Trash2, X } from 'lucide-react';
import { useCopyFeedback } from '@/hooks/useCopyFeedback';
import type { PublicWebhookSubscriptionRecord } from '@/lib/webhooks/types';

const INPUT_CLASS =
  'w-full min-h-[44px] px-3 rounded-sm bg-canvas border border-rule-strong text-base sm:text-sm text-ink';

export interface CreatedWebhookSecret {
  id: string;
  url: string;
  secret: string;
}

interface WebhookSubscriptionsSectionProps {
  subscriptions?: readonly PublicWebhookSubscriptionRecord[];
  creating?: boolean;
  busyIds?: readonly string[];
  feedback?: string | null;
  createdSecret?: CreatedWebhookSecret | null;
  onCreate?: (input: { url: string; events: string[] }) => Promise<boolean>;
  onToggle?: (id: string, paused: boolean) => void;
  onTest?: (id: string) => void;
  onDelete?: (id: string) => void;
  onDismissFeedback?: () => void;
  onDismissCreatedSecret?: () => void;
}

export function WebhookSubscriptionsSection({
  subscriptions = [],
  creating = false,
  busyIds = [],
  feedback = null,
  createdSecret = null,
  onCreate,
  onToggle = () => undefined,
  onTest = () => undefined,
  onDelete = () => undefined,
  onDismissFeedback = () => undefined,
  onDismissCreatedSecret = () => undefined,
}: Readonly<WebhookSubscriptionsSectionProps>) {
  const t = useTranslations('dashboard.dlq.subscriptions');
  const format = useFormatter();
  const { copiedKey, copyText } = useCopyFeedback(2000);
  const [url, setUrl] = useState('');
  const [events, setEvents] = useState('job.completed, job.failed');

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = url.trim();
    if (!trimmed || !onCreate) return;
    const parsedEvents = events.split(',').map((item) => item.trim()).filter(Boolean);
    const created = await onCreate({ url: trimmed, events: parsedEvents });
    if (created) setUrl('');
  };

  return (
    <section aria-label={t('heading')} className="border-t border-rule pt-6 space-y-4">
      <div>
        <h2 className="text-xl text-ink">{t('heading')}</h2>
        <p className="text-sm text-ink-2 mt-1">{t('intro')}</p>
      </div>

      {createdSecret && (
        <div className="p-4 rounded-md bg-success-soft border border-success-edge/40 space-y-3">
          <div className="flex items-start justify-between gap-2">
            <div>
              <p className="text-sm font-semibold text-ink">{t('createdHeading')}</p>
              <p className="text-xs text-ink-2 mt-0.5">{t('secretOnce')}</p>
            </div>
            <button
              type="button"
              onClick={onDismissCreatedSecret}
              aria-label={t('dismissSecret')}
              className="min-w-[44px] min-h-[44px] inline-flex items-center justify-center rounded-sm text-ink-2 hover:bg-surface/60"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
          <div className="flex flex-col sm:flex-row gap-2">
            <input
              type="text"
              readOnly
              value={createdSecret.secret}
              aria-label={t('secretFieldLabel')}
              className="min-h-[44px] font-mono text-xs px-3 rounded-sm bg-surface border border-rule-strong text-ink flex-1 select-all"
            />
            <button
              type="button"
              onClick={() => void copyText(createdSecret.secret, 'subscription-secret')}
              className="btn-primary min-h-[44px] px-4 rounded-sm text-sm font-semibold inline-flex items-center justify-center gap-2 shrink-0"
            >
              {copiedKey === 'subscription-secret' ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
              <span>{copiedKey === 'subscription-secret' ? t('copied') : t('copySecret')}</span>
            </button>
          </div>
        </div>
      )}

      {feedback && (
        <div className="pl-4 pr-2 py-2 rounded-md bg-accent-soft border border-accent-edge text-xs text-accent-ink flex items-center justify-between gap-2">
          <output aria-live="polite" className="block min-w-0">{feedback}</output>
          <button
            type="button"
            onClick={onDismissFeedback}
            aria-label={t('dismissSecret')}
            className="min-w-[44px] min-h-[44px] inline-flex items-center justify-center rounded-sm hover:bg-accent-soft"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      <form onSubmit={(event) => void handleSubmit(event)} className="p-4 rounded-md border border-rule bg-surface space-y-3">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label htmlFor="webhook-subscription-url" className="block text-xs font-medium text-ink-2 mb-1">
              {t('urlLabel')}
            </label>
            <input
              id="webhook-subscription-url"
              type="url"
              required
              value={url}
              onChange={(event) => setUrl(event.target.value)}
              placeholder={t('urlPlaceholder')}
              className={INPUT_CLASS}
            />
          </div>
          <div>
            <label htmlFor="webhook-subscription-events" className="block text-xs font-medium text-ink-2 mb-1">
              {t('eventsLabel')}
            </label>
            <input
              id="webhook-subscription-events"
              type="text"
              value={events}
              onChange={(event) => setEvents(event.target.value)}
              className={INPUT_CLASS}
            />
            <p className="text-xs text-ink-3 mt-1">{t('eventsHint')}</p>
          </div>
        </div>
        <button
          type="submit"
          disabled={creating || url.trim().length === 0}
          className="btn-primary min-h-[44px] inline-flex items-center gap-2 px-4 rounded-sm text-sm font-semibold disabled:opacity-50"
        >
          {creating ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />}
          <span>{creating ? t('creating') : t('add')}</span>
        </button>
      </form>

      {subscriptions.length === 0 ? (
        <p className="text-sm text-ink-3 py-6 px-4 border border-dashed border-rule rounded-sm">{t('empty')}</p>
      ) : (
        <div className="overflow-x-auto max-w-full">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-rule text-ink-3 text-xs">
                <th className="pb-3 pr-4 font-medium">{t('columns.url')}</th>
                <th className="pb-3 pr-4 font-medium">{t('columns.events')}</th>
                <th className="pb-3 pr-4 font-medium">{t('columns.status')}</th>
                <th className="pb-3 font-medium text-right">{t('columns.actions')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-rule">
              {subscriptions.map((subscription) => {
                const busy = busyIds.includes(subscription.id);
                return (
                  <tr key={subscription.id} className="hover:bg-sunken/50">
                    <td className="py-3 pr-4">
                      <div className="font-mono text-xs text-ink-2 break-all">{subscription.url}</div>
                      <div className="font-mono text-xs text-ink-3 mt-0.5">{subscription.id}</div>
                    </td>
                    <td className="py-3 pr-4 font-mono text-xs text-ink-2 break-words">
                      {subscription.events.join(', ')}
                    </td>
                    <td className="py-3 pr-4 whitespace-nowrap">
                      <span
                        className={`inline-flex items-center px-2 py-0.5 rounded-sm text-xs font-medium border ${
                          subscription.paused
                            ? 'bg-sunken text-ink-2 border-rule'
                            : 'bg-success-soft text-success border-success-edge'
                        }`}
                      >
                        {subscription.paused ? t('paused') : t('active')}
                      </span>
                      <div className="text-xs text-ink-3 mt-1">
                        {format.dateTime(new Date(subscription.updatedAt), { dateStyle: 'medium', timeStyle: 'short' })}
                      </div>
                    </td>
                    <td className="py-3 text-right whitespace-nowrap">
                      <div className="inline-flex items-center justify-end gap-1.5">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => onToggle(subscription.id, !subscription.paused)}
                          aria-label={t(subscription.paused ? 'resumeLabel' : 'pauseLabel', { url: subscription.url })}
                          className="min-w-[44px] min-h-[44px] inline-flex items-center justify-center rounded-sm border border-rule text-ink-2 hover:bg-sunken disabled:opacity-50"
                        >
                          {subscription.paused ? <Play className="w-4 h-4" /> : <Pause className="w-4 h-4" />}
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => onTest(subscription.id)}
                          aria-label={t('testLabel', { url: subscription.url })}
                          className="btn-primary min-h-[44px] inline-flex items-center gap-1.5 px-3 rounded-sm text-xs font-semibold disabled:opacity-50"
                        >
                          {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
                          <span>{t('test')}</span>
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => onDelete(subscription.id)}
                          aria-label={t('deleteLabel', { url: subscription.url })}
                          className="min-w-[44px] min-h-[44px] inline-flex items-center justify-center rounded-sm border border-rule text-ink-3 hover:text-danger hover:bg-danger-soft disabled:opacity-50"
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
  );
}
