'use client';

import React from 'react';
import { useLocale, useTranslations } from '#intl';
import { Moon, Sun } from 'lucide-react';
import { Link } from '@/i18n/navigation';
import { useThemeToggle } from '@/hooks/useThemeToggle';
import type { AppLocale } from '@/i18n/routing';
import LanguageSwitcher from './LanguageSwitcher';
import { FOOTER_COLUMNS, footerHrefOf } from './site-links';

export default function Footer() {
  const t = useTranslations('footer');
  const tLinks = useTranslations('siteLinks');
  const tTheme = useTranslations('theme');
  const locale = useLocale() as AppLocale;
  const { isDark, toggleDarkMode } = useThemeToggle();

  return (
    <footer className="bg-sunken text-ink border-t border-rule mt-auto">
      <div className="w-full max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8 md:grid md:grid-cols-2 lg:flex lg:items-start lg:justify-between lg:gap-x-3">
        <div className="flex items-center justify-center md:col-span-2 lg:order-2">
          <nav aria-label={t('navLabel')} className="grid grid-cols-[auto_auto] gap-x-16 gap-y-8 max-[359px]:gap-x-8 md:grid-flow-col md:auto-cols-auto md:gap-8">
            {FOOTER_COLUMNS.map((column) => (
              <div key={column.key}>
                <h2 className="text-sm font-semibold">{t(`columns.${column.key}`)}</h2>
                <ul className="mt-4 space-y-4">
                  {column.links.map((link) => (
                    <li key={link.key}>
                      <Link
                        href={footerHrefOf(link, locale)}
                        className="inline-flex min-h-6 items-center rounded-xs text-sm font-medium text-accent-ink hover:underline transition-colors"
                      >
                        {tLinks(link.key)}
                      </Link>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </nav>
        </div>

        <div className="mt-8 pt-6 border-t border-rule flex items-center justify-center gap-1.5 md:justify-end md:order-3 lg:-mt-3 lg:pt-0 lg:border-t-0 lg:flex-1 lg:order-3">
          <LanguageSwitcher />
          <button
            type="button"
            onClick={toggleDarkMode}
            aria-label={isDark ? tTheme('toLight') : tTheme('toDark')}
            className="min-w-[44px] min-h-[44px] inline-flex items-center justify-center rounded-xs text-ink-2 hover:text-ink hover:bg-canvas/60 transition-colors cursor-pointer"
          >
            {isDark ? <Sun className="size-4" /> : <Moon className="size-4" />}
          </button>
        </div>

        <div className="mt-4 flex flex-col items-center text-sm md:mt-8 md:pt-6 md:border-t md:border-rule md:flex-row md:items-center md:order-2 lg:mt-0 lg:pt-0 lg:border-t-0 lg:flex-1 lg:items-start lg:order-1">
          <span className="whitespace-nowrap">{t('copyright')}</span>
        </div>
      </div>
    </footer>
  );
}
