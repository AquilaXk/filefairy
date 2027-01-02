'use client';

import React, { Suspense, useEffect, useState } from 'react';
import { useTranslations } from '#intl';
import Header from '@/components/Header';
import Footer from '@/components/Footer';
import { AlertCircle, CheckCircle2, Loader2 } from 'lucide-react';
import {
  AuthCredentialsForm,
  GitHubOAuthButton,
  GoogleOAuthButton,
  PasskeySignInButton,
  RegistrationSentPanel,
  TwoFactorForm,
} from '@/components/auth/AuthForms';
import { useAuthController } from '@/components/auth/useAuthController';
import { isWebAuthnSupported } from '@/lib/auth/webauthn-client';

/** What the server offers on this page, read when the page is rendered so the form draws whole at once. */
export interface AuthPageFlags {
  googleEnabled: boolean;
  githubEnabled?: boolean;
  passkeysEnabled?: boolean;
  passwordResetEnabled: boolean;
}

function LoginFormContent({
  googleEnabled,
  githubEnabled = false,
  passkeysEnabled = false,
  passwordResetEnabled,
}: Readonly<AuthPageFlags>) {
  const t = useTranslations('auth');
  const [webAuthnSupported, setWebAuthnSupported] = useState(false);
  const {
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
  } = useAuthController();
  const otherTab = activeTab === 'login' ? 'register' : 'login';
  const registerTitle = t('registerDocumentTitle');
  let heading = activeTab === 'login' ? t('loginHeading') : t('registerHeading');
  if (registeredEmail) heading = t('checkMail.heading');

  useEffect(() => {
    setWebAuthnSupported(isWebAuthnSupported());
  }, []);

  useEffect(() => {
    if (activeTab !== 'register') return;
    const loginTitle = document.title;
    document.title = registerTitle;
    return () => {
      document.title = loginTitle;
    };
  }, [activeTab, registerTitle]);

  const anyBusy = isLoading || isGoogleLoading || isGitHubLoading || isPasskeyLoading;
  const showPasskeyButton = activeTab === 'login' && passkeysEnabled && webAuthnSupported;
  const showAlternativeAuth = googleEnabled || githubEnabled || showPasskeyButton;

  let content: React.ReactNode;
  if (twoFactorRequired) {
    content = (
      <TwoFactorForm
        code={twoFactorCode}
        isBusy={isLoading}
        onCodeChange={setTwoFactorCode}
        onSubmit={(event) => {
          void handleTwoFactorSubmit(event);
        }}
        onCancel={handleTwoFactorCancel}
      />
    );
  } else if (registeredEmail) {
    content = <RegistrationSentPanel email={registeredEmail} onSignIn={() => handleTabSwitch('login')} />;
  } else {
    content = (
      <>
        {showAlternativeAuth && (
          <>
            <div className="space-y-2.5">
              {googleEnabled && (
                <GoogleOAuthButton
                  isGoogleLoading={isGoogleLoading}
                  disabled={anyBusy}
                  onClick={() => {
                    void handleGoogleLogin();
                  }}
                />
              )}
              {githubEnabled && (
                <GitHubOAuthButton
                  isGitHubLoading={isGitHubLoading}
                  disabled={anyBusy}
                  onClick={() => {
                    void handleGitHubLogin();
                  }}
                />
              )}
              {showPasskeyButton && (
                <PasskeySignInButton
                  isPasskeyLoading={isPasskeyLoading}
                  disabled={anyBusy}
                  onClick={() => {
                    void handlePasskeyLogin();
                  }}
                />
              )}
            </div>
            <div className="my-5 flex items-center gap-3 text-sm text-ink-3">
              <span aria-hidden="true" className="flex-1 border-t border-rule" />
              <span>{t('emailDivider')}</span>
              <span aria-hidden="true" className="flex-1 border-t border-rule" />
            </div>
          </>
        )}
        <AuthCredentialsForm
          activeTab={activeTab}
          passwordResetEnabled={passwordResetEnabled}
          name={name}
          email={email}
          password={password}
          confirmPassword={confirmPassword}
          acceptedTerms={acceptedTerms}
          showPassword={showPassword}
          isBusy={anyBusy}
          isSubmitting={isLoading}
          onNameChange={setName}
          onEmailChange={setEmail}
          onPasswordChange={setPassword}
          onConfirmPasswordChange={setConfirmPassword}
          onAcceptedTermsChange={setAcceptedTerms}
          onTogglePassword={() => setShowPassword((prev) => !prev)}
          onSubmit={(event) => {
            void handleSubmit(event);
          }}
        />
        <p className="mt-6 text-center text-sm text-ink-3">
          {t.rich(activeTab === 'login' ? 'switchToRegister' : 'switchToLogin', {
            link: (chunks) => (
              <button
                type="button"
                onClick={() => handleTabSwitch(otherTab)}
                className="font-medium text-accent-ink hover:underline rounded-xs"
              >
                {chunks}
              </button>
            ),
          })}
        </p>
      </>
    );
  }

  return (
    <div className="bg-surface max-w-md w-full border border-rule p-6">
      <div className="text-center">
        <h1 className="text-xl font-semibold text-ink">
          {heading}
        </h1>
      </div>

      <div className="mt-6">
        {error && (
          <div className="mb-5 flex items-start gap-3 p-3 rounded-xs bg-danger-soft border border-danger-edge/25 text-danger text-sm">
            <AlertCircle className="w-5 h-5 shrink-0 mt-0.5" />
            <p role="alert" className="min-w-0">{error}</p>
          </div>
        )}

        {successMessage && (
          <output
            aria-live="polite"
            className="mb-5 flex items-start gap-3 p-3 rounded-xs bg-success-soft border border-success-edge/25 text-success text-sm"
          >
            <CheckCircle2 className="w-5 h-5 shrink-0 mt-0.5" />
            <span>{successMessage}</span>
          </output>
        )}

        {content}
      </div>
    </div>
  );
}

export default function AuthPageView(flags: Readonly<AuthPageFlags>) {
  const t = useTranslations('auth');
  return (
    <div className="min-h-screen flex flex-col">
      <Header />
      <main id="main-content" className="flex-1 flex items-start justify-center pt-8 pb-12 px-6">
        <Suspense
          fallback={
            <output aria-live="polite" className="py-12 flex items-center justify-center">
              <Loader2 className="w-7 h-7 animate-spin text-accent-ink" />
              <span className="sr-only">{t('loading')}</span>
            </output>
          }
        >
          <LoginFormContent {...flags} />
        </Suspense>
      </main>
      <Footer />
    </div>
  );
}
