import { useTranslations } from '#intl';
import { ArrowRight, Check } from 'lucide-react';
import Header from '@/components/Header';
import Footer from '@/components/Footer';
import CreditPlans from '@/components/billing/CreditPlans';
import PricingFaq from '@/components/billing/PricingFaq';
import { Link } from '@/i18n/navigation';
import { CONVERSION_CLASSES, CREDITS_PER_CLASS } from '@/lib/billing/credits';
import type { PublicBillingConfig } from '@/lib/billing/types';
import { formatBytesForDisplay } from '@/lib/format-bytes';
import {
  DEFAULT_FREE_CONCURRENCY,
  DELIVERED_FILE_RETENTION_MINUTES,
  FREE_DAILY_CREDITS,
  FREE_PROCESSING_MINUTES,
  PLAN_CONCURRENCY,
  PLAN_MAX_FILE_BYTES,
  PLAN_PROCESSING_MINUTES,
} from '@/lib/plan-limits';

const LIMIT_ROWS = ['daily', 'fileSize', 'concurrent', 'processing', 'deletion'] as const;
const FEATURE_ROWS = ['formats', 'api', 'noCard'] as const;

/** The limits of the plans and the credit costs, read from `plan-limits` and `credits` so that the figures on the page are the ones the server enforces. */
export function pricingLimitValues(anonymousDaily: number) {
  return {
    daily: FREE_DAILY_CREDITS,
    anonymous: anonymousDaily,
    fileSize: formatBytesForDisplay(PLAN_MAX_FILE_BYTES.free),
    concurrent: DEFAULT_FREE_CONCURRENCY,
    processing: FREE_PROCESSING_MINUTES,
    deletion: DELIVERED_FILE_RETENTION_MINUTES,
    paidFileSize: formatBytesForDisplay(PLAN_MAX_FILE_BYTES.paid),
    paidConcurrent: PLAN_CONCURRENCY.paid,
    paidProcessing: PLAN_PROCESSING_MINUTES.paid,
    general: CREDITS_PER_CLASS.general,
    office: CREDITS_PER_CLASS['office-to-pdf'],
    pdfToOffice: CREDITS_PER_CLASS['pdf-to-office'],
  };
}

/** The pricing page: the free plan with its limits, a package and a subscription of the volume the visitor picks, Enterprise, the credits each conversion uses, and the questions about them (packages and subscriptions read "coming soon" until billing is configured, as `billing` says). */
export default function PricingPageView({ anonymousDaily, billing }: Readonly<{ anonymousDaily: number; billing: PublicBillingConfig | null }>) {
  const t = useTranslations('pricing');
  const values = pricingLimitValues(anonymousDaily);
  const freeCard = (
    <section aria-labelledby="free-plan-heading" className="rounded-md border border-rule bg-surface p-6 sm:p-8 md:p-6 lg:p-5 flex flex-col">
      <h2 id="free-plan-heading" className="text-xl text-ink">{t('plan.name')}</h2>
      <p className="mt-1 text-sm leading-relaxed text-ink-3 md:min-h-12">{t('plan.tagline')}</p>
      <p className="mt-4 text-3xl font-semibold tabular-nums text-ink">{t('plan.price')}</p>
      <Link
        href={{ pathname: '/auth', query: { tab: 'register' } }}
        className="btn-primary mt-5 min-h-[44px] inline-flex items-center justify-center self-start px-5 text-sm font-medium rounded-sm"
      >
        {t('plan.cta')}
      </Link>

      <h3 className="mt-8 text-sm font-semibold text-ink">{t('limitsHeading')}</h3>
      <dl className="mt-2 divide-y divide-rule border-y border-rule">
        {LIMIT_ROWS.map((row) => (
          <div key={row} className="flex items-baseline justify-between gap-3 py-2.5 text-sm">
            <dt className="min-w-0 text-ink-3">{t(`limits.${row}.label`)}</dt>
            <dd className={`font-medium text-ink text-right${row === 'deletion' ? '' : ' whitespace-nowrap shrink-0'}`}>
              {t(`limits.${row}.value`, values)}
            </dd>
          </div>
        ))}
      </dl>

      <h3 className="mt-8 text-sm font-semibold text-ink">{t('includedHeading')}</h3>
      <ul className="mt-3 space-y-2">
        {FEATURE_ROWS.map((row) => (
          <li key={row} className="flex gap-2.5 text-sm leading-relaxed text-ink-2">
            <Check aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-success" />
            <span>{t(`features.${row}`)}</span>
          </li>
        ))}
      </ul>
    </section>
  );

  return (
    <div className="min-h-screen flex flex-col">
      <Header />
      <main id="main-content" className="flex-1">
        <section className="pt-10 pb-8 lg:pt-14">
          <div className="max-w-3xl mx-auto px-4 sm:px-6 lg:px-8 text-center lg:text-left">
            <h1 className="text-3xl sm:text-4xl lg:text-5xl text-ink">{t('title')}</h1>
            <p className="mt-5 text-base sm:text-lg sm:leading-relaxed text-ink-3">{t('intro')}</p>
          </div>
        </section>

        <section aria-label={t('plansLabel')} className="pb-12">
          <div className="max-w-6xl mx-auto px-4 sm:px-6 lg:px-8">
            <CreditPlans billing={billing} freeCard={freeCard} />
          </div>
        </section>

        <section aria-labelledby="credits-heading" className="pb-12">
          <div className="max-w-3xl mx-auto px-4 sm:px-6 lg:px-8">
            <h2 id="credits-heading" className="text-2xl text-ink">{t('creditsHeading')}</h2>
            <p className="mt-3 text-sm leading-relaxed text-ink-3">{t('creditsIntro')}</p>
            <dl className="mt-4 divide-y divide-rule border-y border-rule">
              {CONVERSION_CLASSES.map((row) => (
                <div key={row} className="flex items-baseline justify-between gap-4 py-3 text-sm">
                  <dt className="text-ink-2">{t(`creditRows.${row}.label`)}</dt>
                  <dd className="font-medium text-ink text-right">{t(`creditRows.${row}.value`, { count: CREDITS_PER_CLASS[row] })}</dd>
                </div>
              ))}
              <div className="flex items-baseline justify-between gap-4 py-3 text-sm">
                <dt className="text-ink-2">{t('creditRows.minutes.label')}</dt>
                <dd className="font-medium text-ink text-right">{t('creditRows.minutes.value', { count: 1 })}</dd>
              </div>
            </dl>
          </div>
        </section>

        <section aria-labelledby="faq-heading" className="pb-14">
          <div className="max-w-3xl mx-auto px-4 sm:px-6 lg:px-8">
            <h2 id="faq-heading" className="text-2xl text-ink">{t('faqHeading')}</h2>
            <PricingFaq values={values} />
          </div>
        </section>

        <section className="pb-16 text-center">
          <div className="max-w-3xl mx-auto px-4 sm:px-6 lg:px-8">
            <h2 className="text-2xl text-ink">{t('cta.heading')}</h2>
            <p className="mt-3 text-sm leading-relaxed text-ink-3">{t('cta.body', values)}</p>
            <Link
              href="/"
              className="btn-primary mt-5 min-h-[44px] inline-flex items-center gap-2 px-5 text-sm font-medium rounded-sm"
            >
              <span>{t('cta.button')}</span>
              <ArrowRight aria-hidden="true" className="size-4" />
            </Link>
          </div>
        </section>
      </main>
      <Footer />
    </div>
  );
}
