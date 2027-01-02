'use client';

import React, { useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { useLocale, useTranslations } from '#intl';
import { useRouter } from '@/i18n/navigation';
import {
  isPasskeyUserCancellation,
  startPasskeyAuthentication,
  type PasskeyAuthenticationOptionsJson,
} from '@/lib/auth/webauthn-client';
import { warnBrowserFailure } from '@/lib/browser-failure';
import { fetchJsonSafe } from '@/lib/client-fetch';
import { applySessionChange, type SessionUser } from '@/lib/viewer-plan';
import { TERMS_VERSION } from '@/lib/legal/documents';
import { assertNever } from '@/lib/type-guards';
import { useAuthErrorWording } from '../i18n/error-wording';
import {
  resolveOAuthErrorKey,
  validateRegistrationInput,
  type AuthTab,
} from './AuthForms';

/**
 * What `/api/auth/login`, `/api/auth/register`, and `/api/auth/passkeys/login/verify` answer. A sign-in sends the session's user
 * on success. A sign-up sends no user: its answer is the same 202 for a new address and for one that has an account, and starts
 * no session. A refusal carries its `code`.
 */
type AuthAnswer =
  | { success: true; user?: SessionUser; requiresTwoFactor?: boolean; challengeToken?: string }
  | { success: false; code?: string; error?: string };

interface OAuthStartAnswer {
  success?: boolean;
  url?: string;
  code?: string;
}

interface PasskeyLoginOptionsAnswer {
  success?: boolean;
  challengeId?: string;
  options?: PasskeyAuthenticationOptionsJson;
  code?: string;
}

/** Discriminated-union FSM for authentication submission, OAuth redirect, and passkey ceremony lifecycle. */
export type AuthSubmissionState =
  | { readonly phase: 'idle' }
  | { readonly phase: 'submitting' }
  | { readonly phase: 'google-redirecting' }
  | { readonly phase: 'github-redirecting' }
  | { readonly phase: 'passkey-pending' }
  | { readonly phase: 'two-factor' }
  | { readonly phase: 'two-factor-submitting' }
  | { readonly phase: 'two-factor-error'; readonly message: string }
  | { readonly phase: 'error'; readonly message: string }
  | { readonly phase: 'registered'; readonly email: string }
  | { readonly phase: 'signed-in'; readonly message: string };

interface AuthSubmissionView {
  isLoading: boolean;
  isGoogleLoading: boolean;
  isGitHubLoading: boolean;
  isPasskeyLoading: boolean;
  twoFactorRequired: boolean;
  error: string | null;
  successMessage: string | null;
  registeredEmail: string | null;
}

const IDLE_VIEW: AuthSubmissionView = {
  isLoading: false,
  isGoogleLoading: false,
  isGitHubLoading: false,
  isPasskeyLoading: false,
  twoFactorRequired: false,
  error: null,
  successMessage: null,
  registeredEmail: null,
};

export function projectAuthSubmissionState(status: AuthSubmissionState): AuthSubmissionView {
  switch (status.phase) {
    case 'idle':
      return IDLE_VIEW;
    case 'submitting':
      return { ...IDLE_VIEW, isLoading: true };
    case 'google-redirecting':
      return { ...IDLE_VIEW, isGoogleLoading: true };
    case 'github-redirecting':
      return { ...IDLE_VIEW, isGitHubLoading: true };
    case 'passkey-pending':
      return { ...IDLE_VIEW, isPasskeyLoading: true };
    case 'two-factor':
      return { ...IDLE_VIEW, twoFactorRequired: true };
    case 'two-factor-submitting':
      return { ...IDLE_VIEW, isLoading: true, twoFactorRequired: true };
    case 'two-factor-error':
      return { ...IDLE_VIEW, twoFactorRequired: true, error: status.message };
    case 'error':
      return { ...IDLE_VIEW, error: status.message };
    case 'registered':
      return { ...IDLE_VIEW, registeredEmail: status.email };
    case 'signed-in':
      return { ...IDLE_VIEW, isLoading: true, successMessage: status.message };
    default:
      return assertNever(status);
  }
}

/** The tab a URL asks for: register only when its query names it, login otherwise. */
export function resolveAuthTab(tabParam: string | null): AuthTab {
  return tabParam === 'register' ? 'register' : 'login';
}

export interface AuthTabChoice {
  readonly tab: AuthTab;
  readonly forUrlTab: AuthTab;
}

/** A tab chosen in the page applies to the URL it was chosen on; a new URL tab shows without waiting for an effect. */
export function resolveVisibleAuthTab(urlTab: AuthTab, choice: AuthTabChoice): AuthTab {
  return choice.forUrlTab === urlTab ? choice.tab : urlTab;
}

export function useAuthController() {
  const t = useTranslations('auth');
  const locale = useLocale();
  const authErrorWording = useAuthErrorWording();
  const oauthErrorMessage = (urlError: string | null): string | null => {
    const key = resolveOAuthErrorKey(urlError);
    return key ? t(`oauthErrors.${key}`) : null;
  };
  const router = useRouter();
  const searchParams = useSearchParams();
  const tabParam = searchParams.get('tab');
  const urlError = searchParams.get('error');
  const urlTwoFactor = searchParams.get('twoFactor') === '1';
  const urlTab = resolveAuthTab(tabParam);

  const [tabChoice, setTabChoice] = useState<AuthTabChoice>(() => ({ tab: urlTab, forUrlTab: urlTab }));
  const activeTab = resolveVisibleAuthTab(urlTab, tabChoice);
  const [dismissedUrlError, setDismissedUrlError] = useState<string | null>(null);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [name, setName] = useState('');
  const [acceptedTerms, setAcceptedTerms] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [submission, setSubmission] = useState<AuthSubmissionState>(() =>
    urlTwoFactor ? { phase: 'two-factor' } : { phase: 'idle' }
  );
  const [twoFactorChallenge, setTwoFactorChallenge] = useState<string | null>(null);
  const [twoFactorFromCookie, setTwoFactorFromCookie] = useState(urlTwoFactor);
  const [twoFactorCode, setTwoFactorCode] = useState('');

  const handleTabSwitch = (tab: AuthTab) => {
    setTabChoice({ tab, forUrlTab: urlTab });
    setDismissedUrlError(urlError);
    setTwoFactorChallenge(null);
    setTwoFactorFromCookie(false);
    setTwoFactorCode('');
    setSubmission({ phase: 'idle' });
  };

  const handleTwoFactorCancel = () => {
    setTwoFactorChallenge(null);
    setTwoFactorFromCookie(false);
    setTwoFactorCode('');
    setSubmission({ phase: 'idle' });
  };

  const completeSignIn = (user?: SessionUser) => {
    if (user) applySessionChange(user);
    setTwoFactorChallenge(null);
    setTwoFactorFromCookie(false);
    setTwoFactorCode('');
    setSubmission({ phase: 'signed-in', message: t('messages.signedIn') });
    setTimeout(() => {
      router.push('/dashboard');
      router.refresh();
    }, 500);
  };

  const handleTwoFactorSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!twoFactorChallenge && !twoFactorFromCookie) return;
    const code = twoFactorCode.trim();
    if (!/^\d{6}$/.test(code)) {
      setSubmission({ phase: 'two-factor-error', message: t('messages.twoFactorCodeRequired') });
      return;
    }
    setDismissedUrlError(urlError);
    setSubmission({ phase: 'two-factor-submitting' });
    try {
      const res = await fetch('/api/auth/2fa/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(twoFactorChallenge ? { challengeToken: twoFactorChallenge, code } : { code }),
      });
      const data = (await res.json()) as AuthAnswer;
      if (!res.ok || !data.success) {
        const message =
          data && typeof data === 'object' && 'code' in data && data.code
            ? authErrorWording(data, res.status)
            : t('messages.twoFactorFailed');
        setSubmission({ phase: 'two-factor-error', message });
        return;
      }
      completeSignIn(data.user);
    } catch (error) {
      warnBrowserFailure('Two-factor verification failed', error);
      setSubmission({ phase: 'two-factor-error', message: t('messages.connection') });
    }
  };

  const handleGoogleLogin = async () => {
    if (activeTab === 'register' && !acceptedTerms) {
      setSubmission({ phase: 'error', message: authErrorWording({ code: 'terms_not_accepted' }, 400) });
      return;
    }
    setDismissedUrlError(urlError);
    setSubmission({ phase: 'google-redirecting' });
    try {
      const query = new URLSearchParams({ locale });
      if (acceptedTerms) query.set('acceptedTermsVersion', TERMS_VERSION);
      const { ok, status, data } = await fetchJsonSafe<OAuthStartAnswer>(`/api/auth/google/url?${query}`);
      if (ok && data?.success && data.url) {
        window.location.href = data.url;
        return;
      }
      setSubmission({
        phase: 'error',
        message: data?.code ? authErrorWording(data, status) : t('messages.googleFailed'),
      });
    } catch (error) {
      warnBrowserFailure('Starting Google OAuth failed', error);
      setSubmission({ phase: 'error', message: t('messages.googleNetwork') });
    }
  };

  const handleGitHubLogin = async () => {
    if (activeTab === 'register' && !acceptedTerms) {
      setSubmission({ phase: 'error', message: authErrorWording({ code: 'terms_not_accepted' }, 400) });
      return;
    }
    setDismissedUrlError(urlError);
    setSubmission({ phase: 'github-redirecting' });
    try {
      const query = new URLSearchParams({ locale, format: 'json' });
      if (acceptedTerms) query.set('acceptedTermsVersion', TERMS_VERSION);
      const { ok, status, data } = await fetchJsonSafe<OAuthStartAnswer>(`/api/auth/github/start?${query}`);
      if (ok && data?.success && data.url) {
        window.location.href = data.url;
        return;
      }
      setSubmission({
        phase: 'error',
        message: data?.code ? authErrorWording(data, status) : t('messages.githubFailed'),
      });
    } catch (error) {
      warnBrowserFailure('Starting GitHub OAuth failed', error);
      setSubmission({ phase: 'error', message: t('messages.githubNetwork') });
    }
  };

  const handlePasskeyLogin = async () => {
    setDismissedUrlError(urlError);
    setSubmission({ phase: 'passkey-pending' });
    try {
      const trimmedEmail = email.trim();
      const optionsRes = await fetchJsonSafe<PasskeyLoginOptionsAnswer>('/api/auth/passkeys/login/options', {
        method: 'POST',
        json: trimmedEmail ? { email: trimmedEmail } : {},
      });
      if (!optionsRes.ok || !optionsRes.data?.success || !optionsRes.data.challengeId || !optionsRes.data.options) {
        setSubmission({
          phase: 'error',
          message: optionsRes.data?.code
            ? authErrorWording(optionsRes.data, optionsRes.status)
            : t('messages.passkeyFailed'),
        });
        return;
      }

      const credential = await startPasskeyAuthentication(optionsRes.data.options);
      const verifyRes = await fetchJsonSafe<AuthAnswer>('/api/auth/passkeys/login/verify', {
        method: 'POST',
        json: {
          challengeId: optionsRes.data.challengeId,
          credential,
        },
      });

      const verifyData = verifyRes.data;
      if (!verifyRes.ok || !verifyData || !verifyData.success) {
        const message =
          verifyData && 'code' in verifyData && verifyData.code
            ? authErrorWording(verifyData, verifyRes.status)
            : t('messages.passkeyFailed');
        setSubmission({ phase: 'error', message });
        return;
      }

      if (verifyData.requiresTwoFactor && verifyData.challengeToken) {
        setPassword('');
        setConfirmPassword('');
        setTwoFactorChallenge(verifyData.challengeToken);
        setTwoFactorCode('');
        setSubmission({ phase: 'two-factor' });
        return;
      }

      completeSignIn(verifyData.user);
    } catch (error) {
      if (isPasskeyUserCancellation(error)) {
        setSubmission({ phase: 'error', message: t('messages.passkeyCancelled') });
        return;
      }
      warnBrowserFailure('Passkey sign-in failed', error);
      setSubmission({ phase: 'error', message: t('messages.passkeyFailed') });
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    if (!email || !password) {
      setSubmission({ phase: 'error', message: t('messages.missingFields') });
      return;
    }

    if (activeTab === 'register') {
      const regProblem = validateRegistrationInput(password, confirmPassword);
      if (regProblem) {
        setSubmission({ phase: 'error', message: t(`messages.${regProblem}`) });
        return;
      }
    }

    setDismissedUrlError(urlError);
    setSubmission({ phase: 'submitting' });

    try {
      const endpoint = activeTab === 'register' ? '/api/auth/register' : '/api/auth/login';
      const acceptance = acceptedTerms ? { acceptedTermsVersion: TERMS_VERSION } : {};
      const payload = activeTab === 'register' ? { email, password, name, locale, ...acceptance } : { email, password };

      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      const data = (await res.json()) as AuthAnswer;

      if (!res.ok || !data.success) {
        setSubmission({ phase: 'error', message: authErrorWording(data, res.status) });
        return;
      }

      if (data.requiresTwoFactor && data.challengeToken) {
        setPassword('');
        setConfirmPassword('');
        setTwoFactorChallenge(data.challengeToken);
        setTwoFactorCode('');
        setSubmission({ phase: 'two-factor' });
        return;
      }

      if (!data.user) {
        setPassword('');
        setConfirmPassword('');
        setSubmission({ phase: 'registered', email });
        return;
      }

      // The header and the queue keep their plan across the client-side navigation; the answer names the new session.
      completeSignIn(data.user);
    } catch (error) {
      warnBrowserFailure('Authentication submission failed', error);
      setSubmission({ phase: 'error', message: t('messages.connection') });
    }
  };

  const view = projectAuthSubmissionState(submission);
  const { isLoading, isGoogleLoading, isGitHubLoading, isPasskeyLoading, twoFactorRequired, successMessage, registeredEmail } = view;
  const urlErrorMessage = urlError && dismissedUrlError !== urlError ? oauthErrorMessage(urlError) : null;
  const error = view.error ?? urlErrorMessage;

  return {
    activeTab,
    email,
    password,
    confirmPassword,
    name,
    acceptedTerms,
    showPassword,
    isLoading,
    isGoogleLoading,
    isGitHubLoading,
    isPasskeyLoading,
    twoFactorRequired,
    twoFactorCode,
    error,
    successMessage,
    registeredEmail,
    setEmail,
    setPassword,
    setConfirmPassword,
    setName,
    setAcceptedTerms,
    setShowPassword,
    setTwoFactorCode,
    handleTabSwitch,
    handleGoogleLogin,
    handleGitHubLogin,
    handlePasskeyLogin,
    handleSubmit,
    handleTwoFactorSubmit,
    handleTwoFactorCancel,
  };
}
