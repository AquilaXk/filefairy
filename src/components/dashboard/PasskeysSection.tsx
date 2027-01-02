'use client';

import React, { useEffect, useState } from 'react';
import { useFormatter, useTranslations } from '#intl';
import { KeyRound, Loader2, Trash2 } from 'lucide-react';
import type { PublicPasskeySummary } from '@/lib/auth/types';
import {
  isPasskeyUserCancellation,
  isWebAuthnSupported,
  startPasskeyRegistration,
  type PasskeyRegistrationOptionsJson,
} from '@/lib/auth/webauthn-client';
import { warnBrowserFailure } from '@/lib/browser-failure';
import { fetchJsonSafe } from '@/lib/client-fetch';
import { assertNever } from '@/lib/type-guards';
import { useAuthErrorWording } from '../i18n/error-wording';

const FIELD_CLASS =
  'mt-1.5 w-full min-h-[44px] px-3.5 py-2 rounded-sm bg-canvas border border-rule-strong text-base sm:text-sm text-ink';
const PRIMARY_BTN_CLASS =
  'btn-primary min-h-[44px] inline-flex items-center justify-center gap-2 px-4 py-2 rounded-sm text-sm font-medium disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer';
const REMOVE_BTN_CLASS =
  'min-h-[44px] inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-sm bg-danger-soft text-danger border border-danger-edge text-sm font-medium hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer shrink-0';
const LABEL_CLASS = 'block text-sm font-medium leading-snug text-ink';
const MAX_PASSKEY_LABEL_LENGTH = 64;

interface ProvidersAnswer {
  success?: boolean;
  providers?: { passkeys?: boolean };
}

interface PasskeyListAnswer {
  success?: boolean;
  passkeys?: PublicPasskeySummary[];
}

interface PasskeyRegisterOptionsAnswer {
  success?: boolean;
  challengeId?: string;
  options?: PasskeyRegistrationOptionsJson;
  code?: string;
}

interface PasskeyRegisterVerifyAnswer {
  success?: boolean;
  passkey?: PublicPasskeySummary;
  code?: string;
}

interface PasskeyDeleteAnswer {
  success?: boolean;
  code?: string;
}

type PasskeyActionStatus =
  | { readonly phase: 'idle' }
  | { readonly phase: 'adding' }
  | { readonly phase: 'removing'; readonly id: string }
  | { readonly phase: 'notice'; readonly message: string }
  | { readonly phase: 'error'; readonly message: string };

function projectPasskeyStatus(status: PasskeyActionStatus): {
  adding: boolean;
  removingId: string | null;
  error: string | null;
  notice: string | null;
} {
  switch (status.phase) {
    case 'idle':
      return { adding: false, removingId: null, error: null, notice: null };
    case 'adding':
      return { adding: true, removingId: null, error: null, notice: null };
    case 'removing':
      return { adding: false, removingId: status.id, error: null, notice: null };
    case 'notice':
      return { adding: false, removingId: null, error: null, notice: status.message };
    case 'error':
      return { adding: false, removingId: null, error: status.message, notice: null };
    default:
      return assertNever(status);
  }
}

function isPublicPasskeySummary(item: unknown): item is PublicPasskeySummary {
  if (!item || typeof item !== 'object') return false;
  const rec = item as Record<string, unknown>;
  return (
    typeof rec.id === 'string' &&
    typeof rec.label === 'string' &&
    typeof rec.createdAt === 'number'
  );
}

/**
 * Passkeys management card rendered in Account Security next to TOTP two-factor authentication.
 * Lists registered passkeys, registers new passkeys via WebAuthn with an optional label, and revokes passkeys
 * with localized feedback (including sole-credential lockout refusal).
 */
export function PasskeysSection({
  initialPasskeys,
}: Readonly<{
  initialPasskeys?: readonly PublicPasskeySummary[];
}>) {
  const t = useTranslations('dashboard.security.passkeys');
  const format = useFormatter();
  const authWording = useAuthErrorWording();

  const [webAuthnSupported, setWebAuthnSupported] = useState(false);
  const [providerEnabled, setProviderEnabled] = useState(true);
  const [passkeys, setPasskeys] = useState<PublicPasskeySummary[]>(() =>
    initialPasskeys ? [...initialPasskeys] : []
  );
  const [loadingList, setLoadingList] = useState(false);
  const [label, setLabel] = useState('');
  const [status, setStatus] = useState<PasskeyActionStatus>({ phase: 'idle' });

  useEffect(() => {
    const supported = isWebAuthnSupported();
    setWebAuthnSupported(supported);
    if (!supported || initialPasskeys !== undefined) return;

    const controller = new AbortController();
    setLoadingList(true);
    void Promise.all([
      fetchJsonSafe<ProvidersAnswer>('/api/auth/providers', { signal: controller.signal }),
      fetchJsonSafe<PasskeyListAnswer>('/api/auth/passkeys', { signal: controller.signal }),
    ])
      .then(([providersRes, listRes]) => {
        if (controller.signal.aborted) return;
        if (providersRes.ok && providersRes.data?.providers && providersRes.data.providers.passkeys === false) {
          setProviderEnabled(false);
        }
        if (listRes.ok && Array.isArray(listRes.data?.passkeys)) {
          setPasskeys(listRes.data.passkeys.filter(isPublicPasskeySummary));
        } else if (!listRes.ok) {
          setStatus({ phase: 'error', message: t('loadFailed') });
        }
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        warnBrowserFailure('Loading passkeys failed', error);
        setStatus({ phase: 'error', message: t('loadFailed') });
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingList(false);
      });

    return () => {
      controller.abort();
    };
  }, [initialPasskeys, t]);

  async function handleAddPasskey(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!webAuthnSupported || !providerEnabled) return;
    setStatus({ phase: 'adding' });
    try {
      const optionsRes = await fetchJsonSafe<PasskeyRegisterOptionsAnswer>('/api/auth/passkeys/register/options', {
        method: 'POST',
      });
      if (!optionsRes.ok || !optionsRes.data?.success || !optionsRes.data.challengeId || !optionsRes.data.options) {
        if (optionsRes.status === 403) {
          setStatus({ phase: 'error', message: t('verifyEmailRequired') });
          return;
        }
        if (optionsRes.status === 400) {
          setStatus({ phase: 'error', message: t('limitReached') });
          return;
        }
        setStatus({
          phase: 'error',
          message: optionsRes.data?.code ? authWording(optionsRes.data, optionsRes.status) : t('registerFailed'),
        });
        return;
      }

      const credential = await startPasskeyRegistration(optionsRes.data.options);
      const trimmedLabel = label.trim();
      const verifyRes = await fetchJsonSafe<PasskeyRegisterVerifyAnswer>('/api/auth/passkeys/register/verify', {
        method: 'POST',
        json: {
          challengeId: optionsRes.data.challengeId,
          ...(trimmedLabel ? { label: trimmedLabel } : {}),
          credential,
        },
      });
      if (!verifyRes.ok || !verifyRes.data?.success || !isPublicPasskeySummary(verifyRes.data.passkey)) {
        if (verifyRes.status === 409) {
          setStatus({ phase: 'error', message: t('duplicate') });
          return;
        }
        if (verifyRes.status === 403) {
          setStatus({ phase: 'error', message: t('verifyEmailRequired') });
          return;
        }
        if (verifyRes.status === 400 && !verifyRes.data?.code) {
          setStatus({ phase: 'error', message: t('limitReached') });
          return;
        }
        setStatus({
          phase: 'error',
          message: verifyRes.data?.code ? authWording(verifyRes.data, verifyRes.status) : t('registerFailed'),
        });
        return;
      }

      const createdPasskey = verifyRes.data.passkey;
      setPasskeys((prev) => [...prev, createdPasskey]);
      setLabel('');
      setStatus({ phase: 'notice', message: t('addedSaved') });
    } catch (error) {
      if (isPasskeyUserCancellation(error)) {
        setStatus({ phase: 'error', message: t('cancelled') });
        return;
      }
      warnBrowserFailure('Registering a passkey failed', error);
      setStatus({ phase: 'error', message: t('registerFailed') });
    }
  }

  async function handleRemovePasskey(id: string) {
    setStatus({ phase: 'removing', id });
    try {
      const res = await fetchJsonSafe<PasskeyDeleteAnswer>(`/api/auth/passkeys/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      if (!res.ok || !res.data?.success) {
        if (res.status === 400) {
          setStatus({ phase: 'error', message: t('cannotRemoveSoleMethod') });
          return;
        }
        if (res.status === 404) {
          setPasskeys((prev) => prev.filter((item) => item.id !== id));
          setStatus({ phase: 'error', message: t('notFound') });
          return;
        }
        setStatus({
          phase: 'error',
          message: res.data?.code ? authWording(res.data, res.status) : t('removeFailed'),
        });
        return;
      }
      setPasskeys((prev) => prev.filter((item) => item.id !== id));
      setStatus({ phase: 'notice', message: t('removedSaved') });
    } catch (error) {
      warnBrowserFailure('Removing a passkey failed', error);
      setStatus({ phase: 'error', message: t('removeFailed') });
    }
  }

  const { adding, removingId, error, notice } = projectPasskeyStatus(status);
  const busy = adding || removingId !== null;
  const canRegister = webAuthnSupported && providerEnabled;

  if (!canRegister && passkeys.length === 0) {
    return null;
  }

  let listContent: React.ReactNode;
  if (loadingList) {
    listContent = (
      <div className="flex items-center gap-2 text-sm text-ink-3">
        <Loader2 aria-hidden="true" className="w-4 h-4 animate-spin" />
        <span>{t('loading')}</span>
      </div>
    );
  } else if (passkeys.length === 0) {
    listContent = <p className="text-xs sm:text-sm text-ink-3">{t('empty')}</p>;
  } else {
    listContent = (
      <ul className="divide-y divide-rule rounded-sm border border-rule bg-canvas">
        {passkeys.map((pk) => {
          const isRemovingThis = removingId === pk.id;
          const createdText = format.dateTime(new Date(pk.createdAt), { dateStyle: 'medium' });
          const lastUsedText =
            typeof pk.lastUsedAt === 'number'
              ? t('lastUsedOn', { date: format.dateTime(new Date(pk.lastUsedAt), { dateStyle: 'medium' }) })
              : t('neverUsed');
          return (
            <li
              key={pk.id}
              className="p-3.5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3"
            >
              <div className="min-w-0">
                <p className="text-sm font-medium text-ink break-words">{pk.label}</p>
                <p className="mt-0.5 text-xs text-ink-3">
                  {t('createdOn', { date: createdText })} · {lastUsedText}
                </p>
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleRemovePasskey(pk.id)}
                aria-label={t('removeAriaLabel', { label: pk.label })}
                className={REMOVE_BTN_CLASS}
              >
                {isRemovingThis ? (
                  <Loader2 aria-hidden="true" className="w-4 h-4 animate-spin" />
                ) : (
                  <Trash2 aria-hidden="true" className="w-4 h-4" />
                )}
                <span>{isRemovingThis ? t('removing') : t('remove')}</span>
              </button>
            </li>
          );
        })}
      </ul>
    );
  }

  return (
    <section aria-labelledby="account-passkeys-heading" className="p-5 rounded-md border border-rule space-y-4">
      <div>
        <h3 id="account-passkeys-heading" className="flex items-center gap-2 text-sm font-semibold text-ink">
          <KeyRound aria-hidden="true" className="w-4 h-4 text-accent-ink" />
          <span>{t('heading')}</span>
        </h3>
        <p className="mt-1 text-xs sm:text-sm text-ink-2">{t('intro')}</p>
      </div>

      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
      {notice && (
        <output aria-live="polite" className="block text-sm font-medium text-success">
          {notice}
        </output>
      )}

      {listContent}

      {canRegister ? (
        <form onSubmit={(e) => void handleAddPasskey(e)} className="max-w-md space-y-3 pt-1">
          <div>
            <label htmlFor="account-passkey-label" className={LABEL_CLASS}>
              {t('labelField')}
            </label>
            <input
              id="account-passkey-label"
              type="text"
              maxLength={MAX_PASSKEY_LABEL_LENGTH}
              value={label}
              disabled={busy}
              onChange={(e) => setLabel(e.target.value)}
              placeholder={t('labelPlaceholder')}
              className={FIELD_CLASS}
            />
          </div>
          <button type="submit" disabled={busy} className={PRIMARY_BTN_CLASS}>
            {adding ? (
              <Loader2 aria-hidden="true" className="w-4 h-4 animate-spin" />
            ) : (
              <KeyRound aria-hidden="true" className="w-4 h-4" />
            )}
            <span>{adding ? t('adding') : t('addButton')}</span>
          </button>
        </form>
      ) : (
        <p className="text-xs text-ink-3">{t('unsupported')}</p>
      )}
    </section>
  );
}
