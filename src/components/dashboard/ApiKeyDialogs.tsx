'use client';

import React, { useEffect, useId, useRef, useState } from 'react';
import { Loader2, Pencil, RotateCw, X } from 'lucide-react';
import { useTranslations } from '#intl';
import { useModalDialog } from '@/hooks/useModalDialog';
import { ALL_API_KEY_SCOPES, type ApiKey, type ApiKeyScope } from '@/lib/api-keys/types';

export interface ApiKeyEditPayload {
  name: string;
  scopes: ApiKeyScope[];
  webhookUrl: string;
  allowedIps: string[];
}

const ROTATE_GRACE_CHOICES: ReadonlyArray<{ seconds: number; key: 'immediate' | 'oneHour' | 'oneDay' | 'sevenDays' }> = [
  { seconds: 3600, key: 'oneHour' },
  { seconds: 86400, key: 'oneDay' },
  { seconds: 604800, key: 'sevenDays' },
  { seconds: 0, key: 'immediate' },
];

const FIELD_CLASS =
  'mt-1.5 w-full min-h-[44px] px-3 rounded-sm bg-canvas border border-rule-strong text-base sm:text-sm text-ink';

function resolveInitialScopes(scopes?: readonly ApiKeyScope[]): ApiKeyScope[] {
  if (!scopes || scopes.length === 0 || scopes.includes('*')) {
    return ['convert:write', 'convert:read', 'storage:download'];
  }
  return scopes.filter((scope): scope is ApiKeyScope => ALL_API_KEY_SCOPES.includes(scope));
}

function parseCommaList(raw: string): string[] {
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export function EditApiKeyDialog({
  apiKey,
  pending,
  error,
  onSave,
  onClose,
}: Readonly<{
  apiKey: ApiKey | undefined;
  pending: boolean;
  error: string | null;
  onSave: (id: string, payload: ApiKeyEditPayload) => void;
  onClose: () => void;
}>) {
  const t = useTranslations('dashboard.keys.editDialog');
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const priorFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);

  const [name, setName] = useState('');
  const [scopes, setScopes] = useState<ApiKeyScope[]>([]);
  const [webhookUrl, setWebhookUrl] = useState('');
  const [allowedIpsText, setAllowedIpsText] = useState('');

  const open = Boolean(apiKey);
  const closeUnlessPending = () => {
    if (!pending) onClose();
  };
  useModalDialog(dialogRef, open, closeUnlessPending);

  useEffect(() => {
    if (open && apiKey && !wasOpenRef.current) {
      priorFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      wasOpenRef.current = true;
      setName(apiKey.name);
      setScopes(resolveInitialScopes(apiKey.scopes));
      setWebhookUrl(apiKey.webhookUrl ?? '');
      setAllowedIpsText((apiKey.allowedIps ?? []).join(', '));
      nameInputRef.current?.focus();
    } else if (!open && wasOpenRef.current) {
      wasOpenRef.current = false;
      priorFocusRef.current?.focus();
    }
  }, [open, apiKey]);

  if (!apiKey) return null;

  const toggleScope = (scope: ApiKeyScope, checked: boolean) => {
    setScopes((prev) => {
      if (checked) return prev.includes(scope) ? prev : [...prev, scope];
      return prev.filter((item) => item !== scope);
    });
  };

  const canSubmit = !pending && name.trim().length > 0 && scopes.length > 0;

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      aria-modal="true"
      onCancel={(event) => {
        if (pending) {
          event.preventDefault();
          return;
        }
        event.preventDefault();
        onClose();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !pending) {
          event.preventDefault();
          onClose();
        }
      }}
      className="!m-auto bg-surface rounded-md border border-rule shadow-elev-2 text-ink max-w-lg w-[calc(100%-2rem)] p-0"
    >
      <div className="p-6 space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 id={titleId} className="text-lg font-semibold leading-snug text-ink">
              {t('title')}
            </h2>
            <p className="mt-1 text-sm text-ink-3">{t('description')}</p>
          </div>
          <button
            type="button"
            disabled={pending}
            onClick={closeUnlessPending}
            aria-label={t('close')}
            className="min-w-[44px] min-h-[44px] -mr-2 -mt-2 inline-flex items-center justify-center rounded-sm text-ink-2 hover:text-ink hover:bg-sunken transition-colors shrink-0 disabled:opacity-50"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!canSubmit) return;
            onSave(apiKey.id, {
              name: name.trim(),
              scopes,
              webhookUrl: webhookUrl.trim(),
              allowedIps: parseCommaList(allowedIpsText),
            });
          }}
          className="space-y-4"
        >
          <div>
            <label htmlFor="edit-key-name-input" className="block text-sm font-medium text-ink">
              {t('nameLabel')}
            </label>
            <input
              ref={nameInputRef}
              id="edit-key-name-input"
              type="text"
              required
              disabled={pending}
              value={name}
              onChange={(event) => setName(event.target.value)}
              className={FIELD_CLASS}
            />
          </div>

          <fieldset className="border-0 p-0 m-0">
            <legend className="block text-sm font-medium text-ink mb-2">{t('scopesLabel')}</legend>
            <div className="space-y-1">
              {ALL_API_KEY_SCOPES.map((scope) => (
                <label
                  key={scope}
                  className="min-h-[44px] sm:min-h-[36px] flex items-center gap-2.5 text-xs font-mono text-ink cursor-pointer select-none"
                >
                  <input
                    type="checkbox"
                    disabled={pending}
                    checked={scopes.includes(scope)}
                    onChange={(event) => toggleScope(scope, event.target.checked)}
                    className="size-4 cursor-pointer"
                  />
                  <span>{scope}</span>
                </label>
              ))}
            </div>
            {scopes.length === 0 && (
              <p role="alert" className="text-xs text-danger mt-1">
                {t('scopesRequired')}
              </p>
            )}
          </fieldset>

          <div>
            <label htmlFor="edit-key-webhook-input" className="block text-sm font-medium text-ink">
              {t('webhookLabel')}
            </label>
            <input
              id="edit-key-webhook-input"
              type="url"
              disabled={pending}
              placeholder="https://example.com/webhooks/filefairy"
              value={webhookUrl}
              onChange={(event) => setWebhookUrl(event.target.value)}
              className={FIELD_CLASS}
            />
            <p className="mt-1 text-xs text-ink-3">{t('webhookHint')}</p>
          </div>

          <div>
            <label htmlFor="edit-key-ips-input" className="block text-sm font-medium text-ink">
              {t('allowedIpsLabel')}
            </label>
            <input
              id="edit-key-ips-input"
              type="text"
              disabled={pending}
              placeholder="203.0.113.10, 198.51.100.0/24"
              value={allowedIpsText}
              onChange={(event) => setAllowedIpsText(event.target.value)}
              className={FIELD_CLASS}
            />
            <p className="mt-1 text-xs text-ink-3">{t('allowedIpsHint')}</p>
          </div>

          {error && (
            <p role="alert" className="text-sm text-danger">
              {error}
            </p>
          )}

          <div className="flex flex-col-reverse gap-2 pt-1 sm:flex-row sm:justify-end">
            <button
              type="button"
              disabled={pending}
              onClick={closeUnlessPending}
              className="min-h-[44px] inline-flex items-center justify-center px-4 rounded-sm border border-rule text-ink text-sm font-medium hover:bg-sunken disabled:opacity-50 cursor-pointer"
            >
              {t('cancel')}
            </button>
            <button
              type="submit"
              disabled={!canSubmit}
              aria-busy={pending}
              className="btn-primary min-h-[44px] inline-flex items-center justify-center gap-2 px-4 rounded-sm text-sm font-semibold disabled:opacity-50 cursor-pointer"
            >
              {pending ? <Loader2 aria-hidden="true" className="w-4 h-4 animate-spin" /> : <Pencil aria-hidden="true" className="w-4 h-4" />}
              <span>{pending ? t('saving') : t('save')}</span>
            </button>
          </div>
        </form>
      </div>
    </dialog>
  );
}

export function RotateApiKeyDialog({
  apiKey,
  pending,
  error,
  onConfirm,
  onClose,
}: Readonly<{
  apiKey: ApiKey | undefined;
  pending: boolean;
  error: string | null;
  onConfirm: (id: string, gracePeriodSeconds: number) => void;
  onClose: () => void;
}>) {
  const t = useTranslations('dashboard.keys.rotateDialog');
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const priorFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);
  const [gracePeriodSeconds, setGracePeriodSeconds] = useState(3600);

  const open = Boolean(apiKey);
  const closeUnlessPending = () => {
    if (!pending) onClose();
  };
  useModalDialog(dialogRef, open, closeUnlessPending);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      priorFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      wasOpenRef.current = true;
      setGracePeriodSeconds(3600);
      cancelRef.current?.focus();
    } else if (!open && wasOpenRef.current) {
      wasOpenRef.current = false;
      priorFocusRef.current?.focus();
    }
  }, [open]);

  if (!apiKey) return null;

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      aria-modal="true"
      onCancel={(event) => {
        if (pending) {
          event.preventDefault();
          return;
        }
        event.preventDefault();
        onClose();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !pending) {
          event.preventDefault();
          onClose();
        }
      }}
      className="!m-auto bg-surface rounded-md border border-rule shadow-elev-2 text-ink max-w-md w-[calc(100%-2rem)] p-0"
    >
      <div className="p-6 space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 id={titleId} className="text-lg font-semibold leading-snug text-ink">
              {t('title')}
            </h2>
            <p className="mt-1 text-sm text-ink-3">{t('description', { name: apiKey.name })}</p>
          </div>
          <button
            type="button"
            disabled={pending}
            onClick={closeUnlessPending}
            aria-label={t('close')}
            className="min-w-[44px] min-h-[44px] -mr-2 -mt-2 inline-flex items-center justify-center rounded-sm text-ink-2 hover:text-ink hover:bg-sunken transition-colors shrink-0 disabled:opacity-50"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!pending) onConfirm(apiKey.id, gracePeriodSeconds);
          }}
          className="space-y-4"
        >
          <div>
            <label htmlFor="rotate-key-grace-select" className="block text-sm font-medium text-ink">
              {t('graceLabel')}
            </label>
            <select
              id="rotate-key-grace-select"
              disabled={pending}
              value={gracePeriodSeconds}
              onChange={(event) => setGracePeriodSeconds(Number(event.target.value))}
              className={`${FIELD_CLASS} select-chevron pr-9 cursor-pointer`}
            >
              {ROTATE_GRACE_CHOICES.map((choice) => (
                <option key={choice.seconds} value={choice.seconds}>
                  {t(`graceChoices.${choice.key}`)}
                </option>
              ))}
            </select>
            <p className="mt-1 text-xs text-ink-3">{t('graceHint')}</p>
          </div>

          {error && (
            <p role="alert" className="text-sm text-danger">
              {error}
            </p>
          )}

          <div className="flex flex-col-reverse gap-2 pt-1 sm:flex-row sm:justify-end">
            <button
              ref={cancelRef}
              type="button"
              disabled={pending}
              onClick={closeUnlessPending}
              className="min-h-[44px] inline-flex items-center justify-center px-4 rounded-sm border border-rule text-ink text-sm font-medium hover:bg-sunken disabled:opacity-50 cursor-pointer"
            >
              {t('cancel')}
            </button>
            <button
              type="submit"
              disabled={pending}
              aria-busy={pending}
              className="btn-primary min-h-[44px] inline-flex items-center justify-center gap-2 px-4 rounded-sm text-sm font-semibold disabled:opacity-50 cursor-pointer"
            >
              {pending ? <Loader2 aria-hidden="true" className="w-4 h-4 animate-spin" /> : <RotateCw aria-hidden="true" className="w-4 h-4" />}
              <span>{pending ? t('rotating') : t('confirm')}</span>
            </button>
          </div>
        </form>
      </div>
    </dialog>
  );
}
