'use client';

import React, { useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { useLocale, useTranslations } from '#intl';
import { useRouter } from '@/i18n/navigation';
import { warnBrowserFailure } from '@/lib/browser-failure';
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
 * What `/api/auth/login` and `/api/auth/register` answer. A sign-in sends the session's user on success. A sign-up sends no user:
 * its answer is the same 202 for a new address and for one that has an account, and starts no session. A refusal carries its `code`.
 */
type AuthAnswer =
  | { success: true; user?: SessionUser; requiresTwoFactor?: boolean; challengeToken?: string }
  | { success: false; code?: string; error?: string };

/** Discriminated-union FSM for authentication submission and OAuth redirect lifecycle. */
export type AuthSubmissionState =
  | { readonly phase: 'idle' }
  | { readonly phase: 'submitting' }
  | { readonly phase: 'google-redirecting' }
  | { readonly phase: 'two-factor' }
  | { readonly phase: 'two-factor-submitting' }
  | { readonly phase: 'two-factor-error'; readonly message: string }
  | { readonly phase: 'error'; readonly message: string }
  | { readonly phase: 'registered'; readonly email: string }
  | { readonly phase: 'signed-in'; readonly message: string };

interface AuthSubmissionView {
  isLoading: boolean;
  isGoogleLoading: boolean;
  twoFactorRequired: boolean;
  error: string | null;
  successMessage: string | null;
  registeredEmail: string | null;
}

export function projectAuthSubmissionState(status: AuthSubmissionState): AuthSubmissionView {
  switch (status.phase) {
    case 'idle':
      return { isLoading: false, isGoogleLoading: false, twoFactorRequired: false, error: null, successMessage: null, registeredEmail: null };
    case 'submitting':
      return { isLoading: true, isGoogleLoading: false, twoFactorRequired: false, error: null, successMessage: null, registeredEmail: null };
    case 'google-redirecting':
      return { isLoading: false, isGoogleLoading: true, twoFactorRequired: false, error: null, successMessage: null, registeredEmail: null };
    case 'two-factor':
      return { isLoading: false, isGoogleLoading: false, twoFactorRequired: true, error: null, successMessage: null, registeredEmail: null };
    case 'two-factor-submitting':
      return { isLoading: true, isGoogleLoading: false, twoFactorRequired: true, error: null, successMessage: null, registeredEmail: null };
    case 'two-factor-error':
      return { isLoading: false, isGoogleLoading: false, twoFactorRequired: true, error: status.message, successMessage: null, registeredEmail: null };
    case 'error':
      return { isLoading: false, isGoogleLoading: false, twoFactorRequired: false, error: status.message, successMessage: null, registeredEmail: null };
    case 'registered':
      return { isLoading: false, isGoogleLoading: false, twoFactorRequired: false, error: null, successMessage: null, registeredEmail: status.email };
    case 'signed-in':
      return { isLoading: true, isGoogleLoading: false, twoFactorRequired: false, error: null, successMessage: status.message, registeredEmail: null };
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
      const res = await fetch(`/api/auth/google/url?${query}`);
      const data = await res.json();
      if (data.success && data.url) {
        window.location.href = data.url;
        return;
      }
      setSubmission({
        phase: 'error',
        message: data.code ? authErrorWording(data, res.status) : t('messages.googleFailed'),
      });
    } catch (error) {
      warnBrowserFailure('Starting Google OAuth failed', error);
      setSubmission({ phase: 'error', message: t('messages.googleNetwork') });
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
  const { isLoading, isGoogleLoading, twoFactorRequired, successMessage, registeredEmail } = view;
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
    handleSubmit,
    handleTwoFactorSubmit,
    handleTwoFactorCancel,
  };
}
