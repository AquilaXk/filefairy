'use client';

import React from 'react';
import { useTranslations } from '#intl';
import Header from '@/components/Header';
import Footer from '@/components/Footer';
import type { PublicStatus } from '@/lib/status/public-status';

/** The public status page: the overall state and the website, conversion and storage components. */
export default function StatusPageView({ status }: Readonly<{ status: PublicStatus }>) {
  const t = useTranslations('statusPage');

  return (
    <div className="flex min-h-screen flex-col">
      <Header />

      <main id="main-content" className="mx-auto w-full max-w-3xl flex-1 px-4 py-12 sm:px-6">
        <h1 className="text-2xl text-ink sm:text-3xl">{t('title')}</h1>
        <p className="mt-3 text-sm leading-6 text-ink-2">{t('intro')}</p>

        <p
          role="status"
          className="mt-6 rounded-md border border-rule bg-surface px-4 py-3 text-base font-medium text-ink"
        >
          {t(`state.${status.state}`)}
        </p>

        <ul className="mt-8 divide-y divide-rule rounded-md border border-rule bg-surface">
          {status.components.map((component) => (
            <li key={component.id} className="flex items-center justify-between gap-4 px-4 py-4">
              <h2 id={`status-${component.id}`} className="text-base font-medium text-ink">
                {t(`components.${component.id}`)}
              </h2>
              <span className="text-sm font-medium text-ink-2">
                {t(`componentState.${component.state}`)}
              </span>
            </li>
          ))}
        </ul>
      </main>

      <Footer />
    </div>
  );
}
