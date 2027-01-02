'use client';

import React, { useState } from 'react';
import { useLocale, useTranslations } from '#intl';
import { Lock, ShieldCheck, Trash2 } from 'lucide-react';
import { useRouter } from '@/i18n/navigation';
import type { PublicPasskeySummary, User } from '@/lib/auth/types';
import { BILLING_REFUSAL_CODES, isCodeOf } from '@/lib/refusal-codes';
import { assertNever } from '@/lib/type-guards';
import { applySessionChange } from '@/lib/viewer-plan';
import { useAuthErrorWording, useBillingErrorWording } from '../i18n/error-wording';
import { ConfirmDialog } from './ConfirmDialog';
import { PasskeysSection } from './PasskeysSection';

const FIELD_CLASS =
  'mt-1.5 w-full min-h-[44px] px-3.5 py-2 rounded-sm bg-canvas border border-rule-strong text-base sm:text-sm text-ink';
const PRIMARY_BTN_CLASS =
  'btn-primary min-h-[44px] inline-flex items-center justify-center gap-2 px-4 py-2 rounded-sm text-sm font-medium disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer';
const DANGER_BTN_CLASS =
  'min-h-[44px] inline-flex items-center justify-center gap-2 px-4 py-2 rounded-sm bg-danger-soft text-danger border border-danger-edge text-sm font-medium hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer';
const LABEL_CLASS = 'block text-sm font-medium leading-snug text-ink';
const MIN_NEW_PASSWORD_LENGTH = 8;
const CONFIRM_DELETE_TOKEN = 'DELETE';

async function readJsonPayload(response: Response): Promise<Record<string, unknown>> {
  try {
    const parsed: unknown = await response.json();
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function validatePasswordFields(
  currentPassword: string,
  newPassword: string,
  confirmPassword: string
): 'missing' | 'tooShort' | 'mismatch' | null {
  if (!currentPassword || !newPassword || !confirmPassword) return 'missing';
  if (newPassword.length < MIN_NEW_PASSWORD_LENGTH) return 'tooShort';
  if (newPassword !== confirmPassword) return 'mismatch';
  return null;
}

type PasswordFormStatus =
  | { readonly phase: 'idle' }
  | { readonly phase: 'submitting' }
  | { readonly phase: 'saved' }
  | { readonly phase: 'error'; readonly message: string };

function projectPasswordStatus(status: PasswordFormStatus): { busy: boolean; error: string | null; saved: boolean } {
  switch (status.phase) {
    case 'idle':
      return { busy: false, error: null, saved: false };
    case 'submitting':
      return { busy: true, error: null, saved: false };
    case 'saved':
      return { busy: false, error: null, saved: true };
    case 'error':
      return { busy: false, error: status.message, saved: false };
    default:
      return assertNever(status);
  }
}

function PasswordForm() {
  const t = useTranslations('dashboard.security.password');
  const authWording = useAuthErrorWording();
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [status, setStatus] = useState<PasswordFormStatus>({ phase: 'idle' });

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const problem = validatePasswordFields(currentPassword, newPassword, confirmPassword);
    if (problem) {
      setStatus({ phase: 'error', message: t(problem) });
      return;
    }
    setStatus({ phase: 'submitting' });
    try {
      const response = await fetch('/api/auth/password-change', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword, newPassword }),
      });
      const payload = await readJsonPayload(response);
      if (!response.ok) {
        setStatus({ phase: 'error', message: authWording(payload, response.status) });
        return;
      }
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setStatus({ phase: 'saved' });
    } catch {
      setStatus({ phase: 'error', message: authWording({}, 500) });
    }
  }

  const { busy, error, saved } = projectPasswordStatus(status);

  return (
    <form onSubmit={(e) => void submit(e)} className="max-w-md space-y-4">
      <div>
        <label htmlFor="account-current-password" className={LABEL_CLASS}>
          {t('currentLabel')}
        </label>
        <input
          id="account-current-password"
          type="password"
          autoComplete="current-password"
          value={currentPassword}
          onChange={(e) => setCurrentPassword(e.target.value)}
          className={FIELD_CLASS}
        />
      </div>
      <div>
        <label htmlFor="account-new-password" className={LABEL_CLASS}>
          {t('newLabel')}
        </label>
        <input
          id="account-new-password"
          type="password"
          autoComplete="new-password"
          value={newPassword}
          onChange={(e) => setNewPassword(e.target.value)}
          className={FIELD_CLASS}
        />
      </div>
      <div>
        <label htmlFor="account-confirm-password" className={LABEL_CLASS}>
          {t('confirmLabel')}
        </label>
        <input
          id="account-confirm-password"
          type="password"
          autoComplete="new-password"
          value={confirmPassword}
          onChange={(e) => setConfirmPassword(e.target.value)}
          className={FIELD_CLASS}
        />
      </div>
      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
      {saved && (
        <output aria-live="polite" className="block text-sm font-medium text-success">
          {t('saved')}
        </output>
      )}
      <button type="submit" disabled={busy} className={PRIMARY_BTN_CLASS}>
        <Lock aria-hidden="true" className="w-4 h-4" />
        <span>{busy ? t('submitting') : t('submit')}</span>
      </button>
    </form>
  );
}

type EmailFormStatus =
  | { readonly phase: 'idle' }
  | { readonly phase: 'submitting' }
  | { readonly phase: 'saved' }
  | { readonly phase: 'error'; readonly message: string };

function projectEmailStatus(status: EmailFormStatus): { busy: boolean; error: string | null; saved: boolean } {
  switch (status.phase) {
    case 'idle':
      return { busy: false, error: null, saved: false };
    case 'submitting':
      return { busy: true, error: null, saved: false };
    case 'saved':
      return { busy: false, error: null, saved: true };
    case 'error':
      return { busy: false, error: status.message, saved: false };
    default:
      return assertNever(status);
  }
}

function EmailForm({ user }: Readonly<{ user: User }>) {
  const t = useTranslations('dashboard.security.email');
  const locale = useLocale();
  const authWording = useAuthErrorWording();
  const router = useRouter();
  const requiresPassword = user.provider === 'email';
  const [email, setEmail] = useState('');
  const [currentPassword, setCurrentPassword] = useState('');
  const [status, setStatus] = useState<EmailFormStatus>({ phase: 'idle' });

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const candidate = email.trim();
    if (!candidate) {
      setStatus({ phase: 'error', message: t('missing') });
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(candidate)) {
      setStatus({ phase: 'error', message: t('invalid') });
      return;
    }
    if (requiresPassword && !currentPassword) {
      setStatus({ phase: 'error', message: t('passwordRequired') });
      return;
    }
    setStatus({ phase: 'submitting' });
    try {
      const response = await fetch('/api/auth/email-change', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: candidate,
          locale,
          ...(requiresPassword ? { currentPassword } : {}),
        }),
      });
      const payload = await readJsonPayload(response);
      if (!response.ok) {
        setStatus({ phase: 'error', message: authWording(payload, response.status) });
        return;
      }
      setEmail('');
      setCurrentPassword('');
      setStatus({ phase: 'saved' });
      router.refresh();
    } catch {
      setStatus({ phase: 'error', message: authWording({}, 500) });
    }
  }

  const { busy, error, saved } = projectEmailStatus(status);

  return (
    <form onSubmit={(e) => void submit(e)} className="max-w-md space-y-4">
      <div>
        <label htmlFor="account-email" className={LABEL_CLASS}>
          {t('label')}
        </label>
        <input
          id="account-email"
          type="email"
          autoComplete="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          className={FIELD_CLASS}
        />
      </div>
      {requiresPassword && (
        <div>
          <label htmlFor="account-email-password" className={LABEL_CLASS}>
            {t('passwordLabel')}
          </label>
          <input
            id="account-email-password"
            type="password"
            autoComplete="current-password"
            value={currentPassword}
            onChange={(e) => setCurrentPassword(e.target.value)}
            className={FIELD_CLASS}
          />
        </div>
      )}
      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
      {saved && (
        <output aria-live="polite" className="block text-sm font-medium text-success">
          {t('saved')}
        </output>
      )}
      <button type="submit" disabled={busy} className={PRIMARY_BTN_CLASS}>
        <span>{busy ? t('submitting') : t('submit')}</span>
      </button>
    </form>
  );
}

type TwoFactorActionStatus =
  | { readonly phase: 'idle' }
  | { readonly phase: 'busy' }
  | { readonly phase: 'notice'; readonly message: string }
  | { readonly phase: 'error'; readonly message: string };

function projectTwoFactorStatus(status: TwoFactorActionStatus): { busy: boolean; error: string | null; notice: string | null } {
  switch (status.phase) {
    case 'idle':
      return { busy: false, error: null, notice: null };
    case 'busy':
      return { busy: true, error: null, notice: null };
    case 'notice':
      return { busy: false, error: null, notice: status.message };
    case 'error':
      return { busy: false, error: status.message, notice: null };
    default:
      return assertNever(status);
  }
}

function TwoFactorSection({ user }: Readonly<{ user: User }>) {
  const t = useTranslations('dashboard.security.twoFactor');
  const authWording = useAuthErrorWording();
  const requiresPassword = user.provider === 'email';
  const [enabled, setEnabled] = useState(Boolean(user.twoFactorEnabled));
  const [setupSecret, setSetupSecret] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [currentPassword, setCurrentPassword] = useState('');
  const [status, setStatus] = useState<TwoFactorActionStatus>({ phase: 'idle' });

  async function startSetup() {
    setStatus({ phase: 'busy' });
    try {
      const response = await fetch('/api/auth/2fa/setup', { method: 'POST' });
      const payload = await readJsonPayload(response);
      if (!response.ok || typeof payload.secret !== 'string') {
        setStatus({ phase: 'error', message: authWording(payload, response.status) });
        return;
      }
      setSetupSecret(payload.secret);
      setCode('');
      setCurrentPassword('');
      setStatus({ phase: 'idle' });
    } catch {
      setStatus({ phase: 'error', message: authWording({}, 500) });
    }
  }

  async function enable(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!/^\d{6}$/.test(code.trim())) {
      setStatus({ phase: 'error', message: t('codeRequired') });
      return;
    }
    if (requiresPassword && !currentPassword) {
      setStatus({ phase: 'error', message: t('passwordRequired') });
      return;
    }
    setStatus({ phase: 'busy' });
    try {
      const response = await fetch('/api/auth/2fa/enable', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: code.trim(),
          ...(requiresPassword ? { currentPassword } : {}),
        }),
      });
      const payload = await readJsonPayload(response);
      if (!response.ok) {
        setStatus({ phase: 'error', message: authWording(payload, response.status) });
        return;
      }
      setEnabled(true);
      setSetupSecret(null);
      setCode('');
      setCurrentPassword('');
      setStatus({ phase: 'notice', message: t('enabledSaved') });
    } catch {
      setStatus({ phase: 'error', message: authWording({}, 500) });
    }
  }

  async function disable(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (requiresPassword && !currentPassword) {
      setStatus({ phase: 'error', message: t('passwordRequired') });
      return;
    }
    if (!requiresPassword && !/^\d{6}$/.test(code.trim())) {
      setStatus({ phase: 'error', message: t('codeRequired') });
      return;
    }
    setStatus({ phase: 'busy' });
    try {
      const response = await fetch('/api/auth/2fa/disable', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          requiresPassword ? { currentPassword } : { code: code.trim() }
        ),
      });
      const payload = await readJsonPayload(response);
      if (!response.ok) {
        setStatus({ phase: 'error', message: authWording(payload, response.status) });
        return;
      }
      setEnabled(false);
      setCode('');
      setCurrentPassword('');
      setStatus({ phase: 'notice', message: t('disabledSaved') });
    } catch {
      setStatus({ phase: 'error', message: authWording({}, 500) });
    }
  }

  const { busy, error, notice } = projectTwoFactorStatus(status);

  let controls: React.ReactNode;
  if (enabled) {
    controls = (
      <form onSubmit={(e) => void disable(e)} className="max-w-md space-y-4">
        {requiresPassword ? (
          <div>
            <label htmlFor="account-2fa-disable-password" className={LABEL_CLASS}>
              {t('passwordLabel')}
            </label>
            <input
              id="account-2fa-disable-password"
              type="password"
              autoComplete="current-password"
              value={currentPassword}
              onChange={(e) => setCurrentPassword(e.target.value)}
              className={FIELD_CLASS}
            />
          </div>
        ) : (
          <div>
            <label htmlFor="account-2fa-disable-code" className={LABEL_CLASS}>
              {t('codeLabel')}
            </label>
            <input
              id="account-2fa-disable-code"
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
              className={FIELD_CLASS}
            />
          </div>
        )}
        <button type="submit" disabled={busy} className={DANGER_BTN_CLASS}>
          <span>{busy ? t('disabling') : t('disable')}</span>
        </button>
      </form>
    );
  } else if (setupSecret) {
    controls = (
      <form onSubmit={(e) => void enable(e)} className="max-w-md space-y-4">
        <p className="text-xs sm:text-sm text-ink-2">{t('setupIntro')}</p>
        <div>
          <span className={LABEL_CLASS}>{t('secretLabel')}</span>
          <code className="mt-1.5 block break-all rounded-sm border border-rule bg-sunken px-3 py-2 font-mono text-sm text-ink">
            {setupSecret}
          </code>
        </div>
        <div>
          <label htmlFor="account-2fa-code" className={LABEL_CLASS}>
            {t('codeLabel')}
          </label>
          <input
            id="account-2fa-code"
            type="text"
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
            className={FIELD_CLASS}
          />
        </div>
        {requiresPassword && (
          <div>
            <label htmlFor="account-2fa-password" className={LABEL_CLASS}>
              {t('passwordLabel')}
            </label>
            <input
              id="account-2fa-password"
              type="password"
              autoComplete="current-password"
              value={currentPassword}
              onChange={(e) => setCurrentPassword(e.target.value)}
              className={FIELD_CLASS}
            />
          </div>
        )}
        <button type="submit" disabled={busy} className={PRIMARY_BTN_CLASS}>
          <span>{busy ? t('enabling') : t('enable')}</span>
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            setSetupSecret(null);
            setCode('');
            setCurrentPassword('');
            setStatus({ phase: 'idle' });
          }}
          className="block text-sm font-medium text-accent-ink hover:underline rounded-xs min-h-8"
        >
          {t('cancel')}
        </button>
      </form>
    );
  } else {
    controls = (
      <button type="button" onClick={() => void startSetup()} disabled={busy} className={PRIMARY_BTN_CLASS}>
        <span>{busy ? t('settingUp') : t('setup')}</span>
      </button>
    );
  }

  return (
    <section aria-labelledby="account-2fa-heading" className="p-5 rounded-md border border-rule space-y-4">
      <div>
        <h3 id="account-2fa-heading" className="flex items-center gap-2 text-sm font-semibold text-ink">
          <ShieldCheck aria-hidden="true" className="w-4 h-4 text-accent-ink" />
          <span>{t('heading')}</span>
        </h3>
        <p className="mt-1 text-xs sm:text-sm text-ink-2">{t('intro')}</p>
        <p className="mt-1 text-xs font-medium text-ink-2">{enabled ? t('enabled') : t('disabled')}</p>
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

      {controls}
    </section>
  );
}

function resolveDeleteError(
  status: number,
  payload: Record<string, unknown>,
  drainingMessage: string,
  fallback: string,
  authWording: (payload: unknown, status: number) => string,
  billingWording: (payload: unknown, status: number, fallback: string) => string
): string {
  if (status === 409) return drainingMessage;
  if (status === 502 || isCodeOf(BILLING_REFUSAL_CODES, payload.code)) {
    return billingWording(payload, status, fallback);
  }
  return authWording(payload, status);
}

type DeleteDialogStatus =
  | { readonly phase: 'idle' }
  | { readonly phase: 'submitting' }
  | { readonly phase: 'error'; readonly message: string };

function projectDeleteStatus(status: DeleteDialogStatus): { busy: boolean; error: string | null } {
  switch (status.phase) {
    case 'idle':
      return { busy: false, error: null };
    case 'submitting':
      return { busy: true, error: null };
    case 'error':
      return { busy: false, error: status.message };
    default:
      return assertNever(status);
  }
}

function DeleteAccountDialog({
  user,
  open,
  onClose,
}: Readonly<{ user: User; open: boolean; onClose: () => void }>) {
  const t = useTranslations('dashboard.security.delete');
  const authWording = useAuthErrorWording();
  const billingWording = useBillingErrorWording();
  const router = useRouter();
  const isOAuthAccount = user.provider === 'google' || user.provider === 'github';
  const [credential, setCredential] = useState('');
  const [status, setStatus] = useState<DeleteDialogStatus>({ phase: 'idle' });

  async function submit() {
    setStatus({ phase: 'submitting' });
    const body = isOAuthAccount
      ? { confirm: CONFIRM_DELETE_TOKEN, confirmEmail: credential.trim() }
      : { confirm: CONFIRM_DELETE_TOKEN, password: credential };
    try {
      const response = await fetch('/api/auth/account', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const payload = await readJsonPayload(response);
      if (!response.ok) {
        setStatus({
          phase: 'error',
          message: resolveDeleteError(response.status, payload, t('draining'), t('confirm'), authWording, billingWording),
        });
        return;
      }
      applySessionChange(null);
      router.replace('/auth');
      router.refresh();
    } catch {
      setStatus({ phase: 'error', message: authWording({}, 500) });
    }
  }

  const { busy, error } = projectDeleteStatus(status);

  return (
    <ConfirmDialog
      open={open}
      title={t('heading')}
      description={t('intro')}
      phrase={{
        value: CONFIRM_DELETE_TOKEN,
        inputId: 'account-delete-phrase',
        label: t.rich('confirmPhraseLabel', { code: (chunks) => <code className="font-mono font-semibold text-ink">{chunks}</code> }),
      }}
      confirmLabel={t('confirm')}
      pendingLabel={t('confirming')}
      cancelLabel={t('cancel')}
      closeLabel={t('close')}
      confirmIcon={<Trash2 aria-hidden="true" className="w-4 h-4" />}
      pending={busy}
      error={error}
      confirmBlocked={credential.trim().length === 0}
      onConfirm={() => void submit()}
      onClose={onClose}
    >
      <div>
        <label htmlFor="account-delete-credential" className={LABEL_CLASS}>
          {isOAuthAccount ? t('confirmEmailLabel', { email: user.email }) : t('passwordLabel')}
        </label>
        <input
          id="account-delete-credential"
          type={isOAuthAccount ? 'email' : 'password'}
          autoComplete={isOAuthAccount ? 'email' : 'current-password'}
          value={credential}
          disabled={busy}
          onChange={(e) => setCredential(e.target.value)}
          className={FIELD_CLASS}
        />
      </div>
    </ConfirmDialog>
  );
}

/**
 * Security tab panel with a two-card security settings layout, an SSO notice, and a modal account-deletion confirmation
 * matching `DlqPayloadDialog`.
 */
export function AccountSecurityPanel({
  user,
  initialPasskeys,
}: Readonly<{
  user: User;
  initialPasskeys?: readonly PublicPasskeySummary[];
}>) {
  const t = useTranslations('dashboard.security');
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const isOAuthAccount = user.provider === 'google' || user.provider === 'github';
  let passwordIntro = t('password.intro');
  if (user.provider === 'google') passwordIntro = t('password.oauthNotice');
  else if (user.provider === 'github') passwordIntro = t('password.githubOauthNotice');

  return (
    <div
      id="dashboard-panel-security"
      role="tabpanel"
      aria-labelledby="dashboard-tab-security"
      className="space-y-6"
    >
      <div className="border-t border-rule pt-6 sm:pt-8 space-y-6">
        <div className="border-b border-rule pb-5">
          <h2 className="text-xl sm:text-2xl text-ink">{t('heading')}</h2>
          <p className="text-sm text-ink-2 mt-1">{t('intro')}</p>
        </div>

        <section aria-labelledby="account-password-heading" className="p-5 rounded-md border border-rule space-y-4">
          <div>
            <h3 id="account-password-heading" className="flex items-center gap-2 text-sm font-semibold text-ink">
              <Lock aria-hidden="true" className="w-4 h-4 text-accent-ink" />
              <span>{t('password.heading')}</span>
            </h3>
            <p className="mt-1 text-xs sm:text-sm text-ink-2">
              {passwordIntro}
            </p>
          </div>
          {!isOAuthAccount && <PasswordForm />}
        </section>

        <section aria-labelledby="account-email-heading" className="p-5 rounded-md border border-rule space-y-4">
          <div>
            <h3 id="account-email-heading" className="flex items-center gap-2 text-sm font-semibold text-ink">
              <span>{t('email.heading')}</span>
            </h3>
            <p className="mt-1 text-xs sm:text-sm text-ink-2">{t('email.intro')}</p>
          </div>
          <EmailForm user={user} />
        </section>

        <TwoFactorSection user={user} />

        <PasskeysSection initialPasskeys={initialPasskeys} />

        <section aria-labelledby="account-delete-heading" className="p-5 rounded-md border border-danger-edge bg-surface space-y-4">
          <div>
            <h3 id="account-delete-heading" className="flex items-center gap-2 text-sm font-semibold text-ink">
              <Trash2 aria-hidden="true" className="w-4 h-4 text-danger" />
              <span>{t('delete.heading')}</span>
            </h3>
            <p className="mt-1 text-xs sm:text-sm text-ink-2">{t('delete.intro')}</p>
          </div>
          <div>
            <button type="button" onClick={() => setDeleteDialogOpen(true)} className={DANGER_BTN_CLASS}>
              <Trash2 aria-hidden="true" className="w-4 h-4" />
              <span>{t('delete.open')}</span>
            </button>
          </div>
        </section>
      </div>

      <DeleteAccountDialog user={user} open={deleteDialogOpen} onClose={() => setDeleteDialogOpen(false)} />
    </div>
  );
}
