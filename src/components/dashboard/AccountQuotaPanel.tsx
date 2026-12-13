import React from 'react';
import { useFormatter, useTranslations } from '#intl';
import { Check, Clock, Code2, Coins, Gift, Key, Shield } from 'lucide-react';
import { Link } from '@/i18n/navigation';
import { useTierLabel } from '../i18n/format';
import type { User } from '@/lib/auth/types';
import type { ApiKey, ChargeEntry, QuotaUsage } from '@/lib/api-keys/types';
import { FREE_DAILY_CREDITS } from '@/lib/plan-limits';
import { SubscriptionPanel } from '../billing/SubscriptionPanel';
import { displayedUsage } from './dashboard-types';
import { RecentCharges } from './RecentCharges';

interface AccountQuotaPanelProps {
  user: User;
  quota: QuotaUsage | null;
  apiKeys: ApiKey[];
  charges: ChargeEntry[];
  /** True for an account whose address is not confirmed: its credits are shown once the address is. */
  quotaUnavailable?: boolean;
}

export function AccountQuotaPanel({ user, quota, apiKeys, charges, quotaUnavailable = false }: Readonly<AccountQuotaPanelProps>) {
  const t = useTranslations('dashboard.usage');
  const tQuota = useTranslations('dashboard.quota');
  const format = useFormatter();
  const tierLabel = useTierLabel();
  const activeKeyCount = apiKeys.filter((key) => key.status === 'active').length;
  const dailyLimit = quota?.dailyLimit ?? FREE_DAILY_CREDITS;
  const usedToday = displayedUsage(quota?.usedToday ?? 0, dailyLimit);
  const remaining = Math.max(0, dailyLimit - usedToday);
  const packageCredits = quota?.packageCredits ?? 0;
  const promoCredits = quota?.promoCredits ?? 0;
  const monthly = quota?.period === 'month';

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
          <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-sm text-xs font-medium bg-accent-soft text-accent-ink border border-accent-edge self-start sm:self-auto">
            <Shield className="w-3.5 h-3.5" />
            {t('tier', { tier: tierLabel(user.tier) })}
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <div className="p-4 rounded-md border border-rule">
            <div className="text-xs font-medium text-ink-3">
              {t(monthly ? 'quotaMonth' : 'quota')}
            </div>
            {quotaUnavailable ? (
              <p className="mt-1.5 text-sm text-ink-2">{tQuota('unavailable')}</p>
            ) : (
              <>
                <div className="mt-1.5 text-2xl font-semibold tabular-nums text-ink">
                  {format.number(usedToday)} / {format.number(dailyLimit)}
                </div>
                <p className="mt-1 text-xs text-ink-2">
                  {t(monthly ? 'remainingMonth' : 'remaining', { count: remaining })}
                </p>
              </>
            )}
          </div>

          <div className="p-4 rounded-md border border-rule">
            <div className="text-xs font-medium text-ink-3">
              {t('package')}
            </div>
            <div className="mt-1.5 flex items-center gap-2 text-2xl font-semibold tabular-nums text-ink">
              <Coins className="w-5 h-5 text-accent-ink" />
              <span>{format.number(packageCredits)}</span>
            </div>
            <p className="mt-1 text-xs text-ink-2">
              {t('packageNote', { count: packageCredits })}
            </p>
            {promoCredits > 0 && (
              <div className="mt-3 pt-3 border-t border-rule">
                <div className="text-xs font-medium text-ink-3">
                  {t('promo')}
                </div>
                <div className="mt-1 flex items-center gap-2 text-base font-semibold tabular-nums text-ink">
                  <Gift className="w-4 h-4 text-accent-ink" />
                  <span>{format.number(promoCredits)}</span>
                </div>
                <p className="mt-1 text-xs text-ink-2">
                  {quota?.promoExpiresAt
                    ? t('promoNote', { date: format.dateTime(new Date(quota.promoExpiresAt), { year: 'numeric', month: 'short', day: 'numeric' }) })
                    : t('promoNoteOpen')}
                </p>
              </div>
            )}
          </div>

          <div className="p-4 rounded-md border border-rule">
            <div className="text-xs font-medium text-ink-3">
              {t('activeKeys')}
            </div>
            <div className="mt-1.5 flex items-center gap-2 text-2xl font-semibold tabular-nums text-ink">
              <Key className="w-5 h-5 text-accent-ink" />
              <span>{activeKeyCount}</span>
            </div>
            <p className="mt-1 text-xs text-ink-2">
              {t('activeKeysNote')}
            </p>
          </div>

          <div className="p-4 rounded-md border border-rule">
            <div className="text-xs font-medium text-ink-3">
              {t('reset')}
            </div>
            <div className="mt-1.5 flex items-center gap-2 text-2xl font-semibold tabular-nums text-ink">
              <Clock className="w-5 h-5 text-accent-ink" />
              <span>{monthly && quota?.resetAt ? format.dateTime(new Date(quota.resetAt), { year: 'numeric', month: 'short', day: 'numeric' }) : '00:00 UTC'}</span>
            </div>
            <p className="mt-1 text-xs text-ink-2">
              {quota?.resetAt
                ? t('nextReset', {
                    date: format.dateTime(new Date(quota.resetAt), { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }),
                  })
                : t(monthly ? 'resetMonthly' : 'resetDaily')}
            </p>
          </div>
        </div>

        <SubscriptionPanel />

        <RecentCharges charges={charges} />

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2">
          <div className="p-5 rounded-md border border-rule space-y-2.5">
            <h3 className="text-sm font-semibold text-ink">
              {t('workbench.heading')}
            </h3>
            <ul className="space-y-2 text-xs sm:text-sm text-ink-2">
              <li className="flex items-start gap-2">
                <Check className="w-4 h-4 text-success shrink-0 mt-0.5" />
                <span>{t('workbench.free')}</span>
              </li>
              <li className="flex items-start gap-2">
                <Check className="w-4 h-4 text-success shrink-0 mt-0.5" />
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
                <Check className="w-4 h-4 text-success shrink-0 mt-0.5" />
                <span>{t.rich('api.scopes', { code: (chunks) => <code>{chunks}</code> })}</span>
              </li>
              <li className="flex items-start gap-2">
                <Check className="w-4 h-4 text-success shrink-0 mt-0.5" />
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
            <Code2 className="w-4 h-4" />
            <span>{t('reference')}</span>
          </Link>
        </div>
      </div>
    </div>
  );
}
