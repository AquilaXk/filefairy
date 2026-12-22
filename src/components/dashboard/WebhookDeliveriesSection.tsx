'use client';

import React from 'react';
import { useFormatter, useTranslations } from '#intl';
import type { WebhookDeliveryLogEntry } from '@/lib/webhooks/types';

export function WebhookDeliveriesSection({
  deliveries = [],
}: Readonly<{ deliveries?: readonly WebhookDeliveryLogEntry[] }>) {
  const t = useTranslations('dashboard.dlq.deliveries');
  const format = useFormatter();

  return (
    <section aria-label={t('heading')} className="border-t border-rule pt-6 space-y-4">
      <div>
        <h2 className="text-xl text-ink">{t('heading')}</h2>
        <p className="text-sm text-ink-2 mt-1">{t('intro')}</p>
      </div>
      {deliveries.length === 0 ? (
        <p className="text-sm text-ink-3 py-6 px-4 border border-dashed border-rule rounded-sm">{t('empty')}</p>
      ) : (
        <div className="overflow-x-auto max-w-full">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-rule text-ink-3 text-xs">
                <th className="pb-3 pr-4 font-medium">{t('columns.event')}</th>
                <th className="pb-3 pr-4 font-medium">{t('columns.url')}</th>
                <th className="pb-3 pr-4 font-medium">{t('columns.status')}</th>
                <th className="pb-3 pr-4 font-medium">{t('columns.attempts')}</th>
                <th className="pb-3 font-medium">{t('columns.time')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-rule">
              {deliveries.map((entry) => (
                <tr key={entry.id} className="hover:bg-sunken/50">
                  <td className="py-3 pr-4 font-mono text-xs text-accent-ink whitespace-nowrap">{entry.event}</td>
                  <td className="py-3 pr-4 font-mono text-xs text-ink-2 max-w-xs truncate" title={entry.url}>
                    {entry.url}
                  </td>
                  <td className="py-3 pr-4 whitespace-nowrap">
                    <span
                      className={`inline-flex items-center px-2 py-0.5 rounded-sm text-xs font-medium border ${
                        entry.success
                          ? 'bg-success-soft text-success border-success-edge'
                          : 'bg-danger-soft text-danger border-danger-edge'
                      }`}
                    >
                      {entry.success ? t('delivered') : t('failed')}
                      {entry.statusCode !== undefined ? ` ${entry.statusCode}` : ''}
                    </span>
                  </td>
                  <td className="py-3 pr-4 text-xs text-ink-2 whitespace-nowrap">{entry.attempts}</td>
                  <td className="py-3 text-xs text-ink-2 whitespace-nowrap">
                    {format.dateTime(new Date(entry.createdAt), { dateStyle: 'medium', timeStyle: 'short' })}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
