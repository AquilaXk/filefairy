import React from 'react';
import { useTranslations } from '#intl';
import { Check, Code2, Infinity as InfinityIcon, Key, MailCheck } from 'lucide-react';
import { Link } from '@/i18n/navigation';
import { useFormatBytes } from '../i18n/format';
import type { User } from '@/lib/auth/types';
import type { ApiKey, ChargeEntry, QuotaUsage } from '@/lib/api-keys/types';
import { maxFileBytes, planOfCaller } from '@/lib/plan-limits';

interface AccountQuotaPanelProps {
  user: User;
  apiKeys: ApiKey[];
  /** Kept optional for caller compatibility while credit billing is suspended. */
  quota?: QuotaUsage | null;
  charges?: ChargeEntry[];
  quotaUnavailable?: boolean;
}

export function AccountQuotaPanel({ user, apiKeys }: Readonly<AccountQuotaPanelProps>) {
  const t = useTranslations('dashboard.usage');
  const formatBytes = useFormatBytes();
  const activeKeyCount = apiKeys.filter((key) => key.status === 'active').length;
  const maxFileSize = formatBytes(maxFileBytes(planOfCaller(user)));
  const emailVerified = user.emailVerified !== false;

  return (
    <div
      id="dashboard-panel-usage"
      role="tabpanel"
      aria-labelledby="dashboard-tab-usage"
      className="space-y-6"
    >
      <div className="border-t border-rule pt-6 sm:pt-8 space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-rule pb-5">
          <div>
            <h2 className="text-xl sm:text-2xl text-ink">
              {t('heading')}
            </h2>
            <p className="text-sm text-ink-2 mt-1">
              {t('intro')}
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div className="p-4 rounded-md border border-rule">
            <div className="text-xs font-medium text-ink-3">
              {t('conversions')}
            </div>
            <div className="mt-1.5 flex items-center gap-2 text-2xl font-semibold text-ink">
              <InfinityIcon className="w-5 h-5 text-accent-ink shrink-0" aria-hidden="true" />
              <span>{t('unlimited')}</span>
            </div>
            <p className="mt-1 text-xs text-ink-2">
              {t('unlimitedNote', { size: maxFileSize })}
            </p>
          </div>

          <div className="p-4 rounded-md border border-rule">
            <div className="text-xs font-medium text-ink-3">
              {t('activeKeys')}
            </div>
            <div className="mt-1.5 flex items-center gap-2 text-2xl font-semibold tabular-nums text-ink">
              <Key className="w-5 h-5 text-accent-ink shrink-0" aria-hidden="true" />
              <span>{activeKeyCount}</span>
            </div>
            <p className="mt-1 text-xs text-ink-2">
              {t('activeKeysNote')}
            </p>
          </div>

          <div className="p-4 rounded-md border border-rule">
            <div className="text-xs font-medium text-ink-3">
              {t('emailStatus')}
            </div>
            <div className="mt-1.5 flex items-center gap-2 text-2xl font-semibold text-ink">
              <MailCheck className="w-5 h-5 text-accent-ink shrink-0" aria-hidden="true" />
              <span>{t(emailVerified ? 'emailVerified' : 'emailPending')}</span>
            </div>
            <p className="mt-1 text-xs text-ink-2">
              {t(emailVerified ? 'emailVerifiedNote' : 'emailPendingNote')}
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2">
          <div className="p-5 rounded-md border border-rule space-y-2.5">
            <h3 className="text-sm font-semibold text-ink">
              {t('workbench.heading')}
            </h3>
            <ul className="space-y-2 text-xs sm:text-sm text-ink-2">
              <li className="flex items-start gap-2">
                <Check className="w-4 h-4 text-success shrink-0 mt-0.5" aria-hidden="true" />
                <span>{t('workbench.free')}</span>
              </li>
              <li className="flex items-start gap-2">
                <Check className="w-4 h-4 text-success shrink-0 mt-0.5" aria-hidden="true" />
                <span>{t('workbench.local')}</span>
              </li>
            </ul>
          </div>

          <div className="p-5 rounded-md border border-rule space-y-2.5">
            <h3 className="text-sm font-semibold text-ink">
              {t('api.heading')}
            </h3>
            <ul className="space-y-2 text-xs sm:text-sm text-ink-2">
              <li className="flex items-start gap-2">
                <Check className="w-4 h-4 text-success shrink-0 mt-0.5" aria-hidden="true" />
                <span>{t.rich('api.scopes', { code: (chunks) => <code>{chunks}</code> })}</span>
              </li>
              <li className="flex items-start gap-2">
                <Check className="w-4 h-4 text-success shrink-0 mt-0.5" aria-hidden="true" />
                <span>{t('api.isolation')}</span>
              </li>
            </ul>
          </div>
        </div>

        <div className="pt-2 flex flex-wrap items-center gap-3">
          <Link
            href="/api-docs"
            className="btn-primary min-h-[44px] inline-flex items-center gap-2 px-4 py-2 rounded-sm text-sm font-medium"
          >
            <Code2 className="w-4 h-4" aria-hidden="true" />
            <span>{t('reference')}</span>
          </Link>
        </div>
      </div>
    </div>
  );
}
