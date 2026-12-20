'use client';

import React, { useRef, useState } from 'react';
import { Check, Copy, Loader2, RotateCw, X } from 'lucide-react';
import { useFormatter, useTranslations } from '#intl';
import type { ApiKey } from '@/lib/api-keys/types';
import { useCopyFeedback } from '@/hooks/useCopyFeedback';
import { useDashboardErrorWording } from '../i18n/error-wording';

const GRACE_CHOICES: ReadonlyArray<{ seconds: number; key: 'oneHour' | 'oneDay' | 'sevenDays' }> = [
  { seconds: 3600, key: 'oneHour' },
  { seconds: 86400, key: 'oneDay' },
  { seconds: 604800, key: 'sevenDays' },
];

interface RotationResult {
  secret: string;
  expiresAt?: string | number;
  previousExpiresAt?: string | number | null;
}

const INPUT_CLASS =
  'w-full min-h-[44px] px-3 rounded-sm bg-canvas border border-rule-strong text-base sm:text-sm text-ink';

export function WebhookSecretRotateCard({ apiKeys = [] }: Readonly<{ apiKeys?: ApiKey[] }>) {
  const t = useTranslations('dashboard.dlq.rotateSecret');
  const format = useFormatter();
  const problemWording = useDashboardErrorWording();
  const { copiedKey, copyText } = useCopyFeedback(2000);

  const [targetKind, setTargetKind] = useState<'apiKey' | 'endpoint'>(apiKeys.length > 0 ? 'apiKey' : 'endpoint');
  const [selectedKeyId, setSelectedKeyId] = useState(apiKeys[0]?.id ?? '');
  const [endpointId, setEndpointId] = useState('');
  const [graceSeconds, setGraceSeconds] = useState(86400);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<RotationResult | null>(null);
  const idempotencyRef = useRef<{ signature: string; key: string } | null>(null);

  const activeKeyId = selectedKeyId || apiKeys[0]?.id || '';
  const canSubmit =
    !pending && (targetKind === 'apiKey' ? activeKeyId.length > 0 : endpointId.trim().length > 0);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!canSubmit) return;
    setPending(true);
    setError(null);
    const payload =
      targetKind === 'apiKey'
        ? { apiKeyId: activeKeyId, graceSeconds }
        : { endpointId: endpointId.trim(), graceSeconds };
    const signature = JSON.stringify(payload);
    if (!idempotencyRef.current || idempotencyRef.current.signature !== signature) {
      const key =
        typeof globalThis.crypto?.randomUUID === 'function'
          ? globalThis.crypto.randomUUID()
          : `idem_${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
      idempotencyRef.current = { signature, key };
    }
    const idempotencyKey = idempotencyRef.current.key;
    try {
      const res = await fetch('/api/v1/webhooks/secrets/rotate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
        body: JSON.stringify(payload),
      });
      const data: unknown = await res.json().catch(() => null);
      if (
        res.ok &&
        data &&
        typeof data === 'object' &&
        'success' in data &&
        data.success === true &&
        'secret' in data &&
        typeof data.secret === 'string'
      ) {
        idempotencyRef.current = null;
        const record = data as Record<string, unknown>;
        setResult({
          secret: record.secret as string,
          expiresAt: record.expiresAt as string | number | undefined,
          previousExpiresAt: record.previousExpiresAt as string | number | null | undefined,
        });
        return;
      }
      setError(problemWording(data, res.status, t('failed')));
    } catch {
      setError(t('networkError'));
    } finally {
      setPending(false);
    }
  };

  return (
    <section aria-label={t('heading')} className="border-t border-rule pt-6 space-y-4">
      <div>
        <h3 className="text-lg text-ink">{t('heading')}</h3>
        <p className="text-sm text-ink-2 mt-1">{t('intro')}</p>
      </div>

      {result && (
        <div className="p-4 rounded-md bg-success-soft border border-success-edge/40 space-y-3">
          <div className="flex items-start justify-between gap-2">
            <div>
              <p className="text-sm font-semibold text-ink">{t('resultHeading')}</p>
              <p className="text-xs text-ink-2 mt-0.5">{t('resultOnce')}</p>
              {result.previousExpiresAt && (
                <p className="text-xs text-accent-ink mt-1">
                  {t('previousValidUntil', {
                    date: format.dateTime(new Date(result.previousExpiresAt), {
                      dateStyle: 'medium',
                      timeStyle: 'short',
                    }),
                  })}
                </p>
              )}
            </div>
            <button
              type="button"
              onClick={() => setResult(null)}
              aria-label={t('dismissResult')}
              className="min-w-[44px] min-h-[44px] inline-flex items-center justify-center rounded-sm text-ink-2 hover:text-ink hover:bg-surface/60"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
          <div className="flex flex-col sm:flex-row gap-2">
            <input
              type="text"
              readOnly
              value={result.secret}
              aria-label={t('secretFieldLabel')}
              className="min-h-[44px] font-mono text-sm px-3 rounded-sm bg-surface border border-rule-strong text-ink flex-1 select-all"
            />
            <button
              type="button"
              onClick={() => void copyText(result.secret, 'webhook-secret')}
              className="btn-primary min-h-[44px] px-4 rounded-sm text-sm font-semibold inline-flex items-center justify-center gap-2 shrink-0"
            >
              {copiedKey === 'webhook-secret' ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
              <span>{copiedKey === 'webhook-secret' ? t('copied') : t('copy')}</span>
            </button>
          </div>
        </div>
      )}

      <form onSubmit={(event) => void handleSubmit(event)} className="p-4 rounded-md border border-rule bg-surface space-y-4">
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div>
            <label htmlFor="webhook-target-kind" className="block text-xs font-medium text-ink-2 mb-1.5">
              {t('targetTypeLabel')}
            </label>
            <select
              id="webhook-target-kind"
              value={targetKind}
              onChange={(event) => setTargetKind(event.target.value === 'endpoint' ? 'endpoint' : 'apiKey')}
              className={`${INPUT_CLASS} select-chevron pr-9 cursor-pointer`}
            >
              <option value="apiKey" disabled={apiKeys.length === 0}>
                {t('targetApiKey')}
              </option>
              <option value="endpoint">{t('targetEndpoint')}</option>
            </select>
          </div>

          <div>
            {targetKind === 'apiKey' ? (
              <>
                <label htmlFor="webhook-apikey-select" className="block text-xs font-medium text-ink-2 mb-1.5">
                  {t('apiKeyLabel')}
                </label>
                <select
                  id="webhook-apikey-select"
                  value={activeKeyId}
                  onChange={(event) => setSelectedKeyId(event.target.value)}
                  className={`${INPUT_CLASS} select-chevron pr-9 cursor-pointer`}
                >
                  {apiKeys.map((key) => (
                    <option key={key.id} value={key.id}>
                      {key.name} ({key.prefix})
                    </option>
                  ))}
                </select>
              </>
            ) : (
              <>
                <label htmlFor="webhook-endpoint-input" className="block text-xs font-medium text-ink-2 mb-1.5">
                  {t('endpointLabel')}
                </label>
                <input
                  id="webhook-endpoint-input"
                  type="text"
                  placeholder={t('endpointPlaceholder')}
                  value={endpointId}
                  onChange={(event) => setEndpointId(event.target.value)}
                  className={INPUT_CLASS}
                />
              </>
            )}
          </div>

          <div>
            <label htmlFor="webhook-grace-select" className="block text-xs font-medium text-ink-2 mb-1.5">
              {t('graceLabel')}
            </label>
            <select
              id="webhook-grace-select"
              value={graceSeconds}
              onChange={(event) => setGraceSeconds(Number(event.target.value))}
              className={`${INPUT_CLASS} select-chevron pr-9 cursor-pointer`}
            >
              {GRACE_CHOICES.map((choice) => (
                <option key={choice.seconds} value={choice.seconds}>
                  {t(`graceChoices.${choice.key}`)}
                </option>
              ))}
            </select>
          </div>
        </div>

        {error && (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        )}

        <div>
          <button
            type="submit"
            disabled={!canSubmit}
            aria-busy={pending}
            className="btn-primary min-h-[44px] inline-flex items-center gap-2 px-4 py-2 rounded-sm text-sm font-semibold disabled:opacity-50 cursor-pointer"
          >
            {pending ? <Loader2 className="w-4 h-4 animate-spin" /> : <RotateCw className="w-4 h-4" />}
            <span>{pending ? t('rotating') : t('submit')}</span>
          </button>
        </div>
      </form>
    </section>
  );
}
