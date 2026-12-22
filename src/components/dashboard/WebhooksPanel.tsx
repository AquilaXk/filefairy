import React, { useState } from 'react';
import { useFormatter, useTranslations } from '#intl';
import { Eye, Inbox, Loader2, Play, RefreshCw, Trash2, X } from 'lucide-react';
import type { ApiKey, WebhookDlqEntry } from '@/lib/api-keys/types';
import type { PublicWebhookSubscriptionRecord, WebhookDeliveryLogEntry } from '@/lib/webhooks/types';
import { ConfirmDialog } from './ConfirmDialog';
import { DlqPayloadDialog } from './DlqPayloadDialog';
import { WebhookDeliveriesSection } from './WebhookDeliveriesSection';
import { WebhookSecretRotateCard } from './WebhookSecretRotateCard';
import { WebhookSubscriptionsSection, type CreatedWebhookSecret } from './WebhookSubscriptionsSection';

interface WebhooksPanelProps {
  entries: WebhookDlqEntry[];
  apiKeys?: ApiKey[];
  loading: boolean;
  replayingId: string | null;
  feedback: string | null;
  inspectingEntry: WebhookDlqEntry | null;
  subscriptions?: readonly PublicWebhookSubscriptionRecord[];
  deliveries?: readonly WebhookDeliveryLogEntry[];
  creatingSubscription?: boolean;
  busySubscriptionIds?: readonly string[];
  subscriptionFeedback?: string | null;
  createdSecret?: CreatedWebhookSecret | null;
  onCreateSubscription?: (input: { url: string; events: string[] }) => Promise<boolean>;
  onToggleSubscription?: (id: string, paused: boolean) => void;
  onTestSubscription?: (id: string) => void;
  onDeleteSubscription?: (id: string) => void;
  onDismissSubscriptionFeedback?: () => void;
  onDismissCreatedSecret?: () => void;
  onRefresh: () => void;
  onClearAll: () => void;
  onDismissFeedback: () => void;
  onInspect: (entry: WebhookDlqEntry | null) => void;
  onReplay: (id: string) => void;
  onDelete: (id: string) => void;
}

export function WebhooksPanel({
  entries,
  apiKeys = [],
  loading,
  replayingId,
  feedback,
  inspectingEntry,
  subscriptions = [],
  deliveries = [],
  creatingSubscription = false,
  busySubscriptionIds = [],
  subscriptionFeedback = null,
  createdSecret = null,
  onCreateSubscription,
  onToggleSubscription,
  onTestSubscription,
  onDeleteSubscription,
  onDismissSubscriptionFeedback,
  onDismissCreatedSecret,
  onRefresh,
  onClearAll,
  onDismissFeedback,
  onInspect,
  onReplay,
  onDelete,
}: Readonly<WebhooksPanelProps>) {
  const t = useTranslations('dashboard.dlq');
  const format = useFormatter();
  const deleteText = useTranslations('dashboard.dlq.deleteDialog');
  const clearText = useTranslations('dashboard.dlq.clearDialog');
  const [confirming, setConfirming] = useState<{ kind: 'clear' } | { kind: 'delete'; id: string } | null>(null);
  const closeConfirmation = () => setConfirming(null);
  return (
    <div
      id="dashboard-panel-dlq"
      role="tabpanel"
      aria-labelledby="dashboard-tab-dlq"
      className="space-y-6"
    >
      <WebhookSubscriptionsSection
        subscriptions={subscriptions}
        creating={creatingSubscription}
        busyIds={busySubscriptionIds}
        feedback={subscriptionFeedback}
        createdSecret={createdSecret}
        onCreate={onCreateSubscription}
        onToggle={onToggleSubscription}
        onTest={onTestSubscription}
        onDelete={onDeleteSubscription}
        onDismissFeedback={onDismissSubscriptionFeedback}
        onDismissCreatedSecret={onDismissCreatedSecret}
      />

      <div className="border-t border-rule pt-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-6">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-xl text-ink">
                {t('heading')}
              </h2>
              {entries.length > 0 && (
                <span className="px-2.5 py-0.5 rounded-sm text-xs font-medium bg-danger-soft text-danger border border-danger-edge">
                  {t('failedCount', { count: entries.length })}
                </span>
              )}
            </div>
            <p className="text-sm text-ink-2 mt-1">
              {t('intro')}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 self-start sm:self-auto">
            <button
              type="button"
              onClick={onRefresh}
              disabled={loading}
              className="min-h-[44px] inline-flex items-center gap-2 px-4 py-2 rounded-sm border border-rule text-xs font-medium hover:bg-sunken transition-colors"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              <span>{t('refresh')}</span>
            </button>
            {entries.length > 0 && (
              <button
                type="button"
                onClick={() => setConfirming({ kind: 'clear' })}
                className="min-h-[44px] inline-flex items-center gap-2 px-4 py-2 rounded-sm border border-danger-edge text-danger text-xs font-medium hover:bg-danger-soft transition-colors"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>{t('clear')}</span>
              </button>
            )}
          </div>
        </div>

        {feedback && (
          <div className="mb-4 pl-4 pr-2 py-2 rounded-md bg-accent-soft border border-accent-edge text-xs text-accent-ink flex items-center justify-between gap-2">
            <output aria-live="polite" className="block min-w-0">{feedback}</output>
            <button
              type="button"
              onClick={onDismissFeedback}
              aria-label={t('dismissFeedback')}
              className="min-w-[44px] min-h-[44px] inline-flex items-center justify-center rounded-sm hover:bg-accent-soft"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {entries.length === 0 ? (
          <div className="text-center py-14 border border-dashed border-rule rounded-sm">
            <Inbox className="w-10 h-10 text-ink-3 mx-auto mb-2.5" />
            <p className="text-base font-semibold text-ink">
              {t('emptyHeading')}
            </p>
            <p className="text-xs text-ink-3 mt-1 max-w-sm mx-auto">
              {t('emptyBody')}
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto max-w-full">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-rule text-ink-3 text-xs">
                  <th className="pb-3 pr-4 font-medium">{t('columns.event')}</th>
                  <th className="pb-3 pr-4 font-medium">{t('columns.target')}</th>
                  <th className="pb-3 pr-4 font-medium">{t('columns.status')}</th>
                  <th className="pb-3 pr-4 font-medium">{t('columns.failedAt')}</th>
                  <th className="pb-3 pr-4 font-medium">{t('columns.retries')}</th>
                  <th className="pb-3 font-medium text-right">{t('columns.actions')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-rule">
                {entries.map((entry) => {
                  const isReplayed = entry.status === 'replayed';
                  return (
                    <tr
                      key={entry.id}
                      className="hover:bg-sunken/50"
                    >
                      <td className="py-3.5 pr-4 whitespace-nowrap">
                        <span className="font-mono text-xs font-medium text-accent-ink">
                          {entry.event}
                        </span>
                      </td>
                      <td
                        className="py-3.5 pr-4 font-mono text-xs max-w-xs truncate text-ink-2"
                        title={entry.targetUrl}
                      >
                        {entry.targetUrl}
                      </td>
                      <td className="py-3.5 pr-4 whitespace-nowrap">
                        <span
                          className={`inline-flex items-center px-2 py-0.5 rounded-sm text-xs font-medium border ${
                            isReplayed
                              ? 'bg-success-soft text-success border-success-edge'
                              : 'bg-danger-soft text-danger border-danger-edge'
                          }`}
                        >
                          {isReplayed ? t('replayed') : `HTTP ${entry.finalStatusCode ?? 'ERR'}`}
                        </span>
                      </td>
                      <td className="py-3.5 pr-4 text-xs text-ink-2 whitespace-nowrap">
                        {format.dateTime(new Date(entry.failedAt), { dateStyle: 'medium', timeStyle: 'short' })}
                      </td>
                      <td className="py-3.5 pr-4 text-xs text-ink-2 whitespace-nowrap">
                        {t('attempts', { count: entry.retryCount })}
                      </td>
                      <td className="py-3.5 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => onInspect(entry)}
                            aria-label={t('inspectLabel', { event: entry.event })}
                            className="min-w-[44px] min-h-[44px] inline-flex items-center justify-center rounded-sm border border-rule hover:bg-sunken text-ink-2 hover:text-ink transition-colors"
                          >
                            <Eye className="w-4 h-4" />
                          </button>
                          <button
                            type="button"
                            onClick={() => onReplay(entry.id)}
                            disabled={replayingId === entry.id}
                            aria-label={t('replayLabel', { id: entry.id })}
                            className="btn-primary min-h-[44px] inline-flex items-center gap-1.5 px-3 rounded-sm text-xs font-medium disabled:opacity-60"
                          >
                            {replayingId === entry.id ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <Play className="w-3.5 h-3.5" />
                            )}
                            <span>{t('replay')}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirming({ kind: 'delete', id: entry.id })}
                            aria-label={t('deleteLabel', { id: entry.id })}
                            className="min-w-[44px] min-h-[44px] inline-flex items-center justify-center rounded-sm border border-rule hover:bg-danger-soft text-danger transition-colors"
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
      </div>

      <DlqPayloadDialog
        entry={inspectingEntry}
        onClose={() => onInspect(null)}
        onReplay={onReplay}
      />

      <ConfirmDialog
        open={confirming?.kind === 'delete'}
        title={deleteText('title')}
        warning={deleteText('warning')}
        details={
          confirming?.kind === 'delete' && (
            <dl className="px-3.5 py-3 rounded-sm bg-sunken border border-rule text-sm">
              <div className="flex gap-2">
                <dt className="text-ink-3 shrink-0">{deleteText('id')}</dt>
                <dd className="font-mono text-xs text-ink-2 break-all pt-0.5">{confirming.id}</dd>
              </div>
            </dl>
          )
        }
        confirmLabel={deleteText('confirm')}
        cancelLabel={deleteText('cancel')}
        closeLabel={deleteText('close')}
        confirmIcon={<Trash2 aria-hidden="true" className="w-4 h-4" />}
        onConfirm={() => {
          if (confirming?.kind === 'delete') onDelete(confirming.id);
          closeConfirmation();
        }}
        onClose={closeConfirmation}
      />
      <ConfirmDialog
        open={confirming?.kind === 'clear'}
        title={clearText('title')}
        warning={clearText('warning', { count: entries.length })}
        confirmLabel={clearText('confirm')}
        cancelLabel={clearText('cancel')}
        closeLabel={clearText('close')}
        confirmIcon={<Trash2 aria-hidden="true" className="w-4 h-4" />}
        onConfirm={() => {
          onClearAll();
          closeConfirmation();
        }}
        onClose={closeConfirmation}
      />

      <WebhookDeliveriesSection deliveries={deliveries} />

      <WebhookSecretRotateCard apiKeys={apiKeys} />
    </div>
  );
}
