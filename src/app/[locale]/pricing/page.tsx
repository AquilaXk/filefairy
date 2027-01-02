import { notFound } from 'next/navigation';
import PricingPageView from '@/components/pages/PricingPageView';
import PageMessages from '@/i18n/PageMessages';
import { localizedPageMetadata, resolvePageLocale, type LocaleParams } from '@/i18n/page';
import { readPublicBillingConfig } from '@/lib/billing/config';
import { getAnonymousDailyLimit } from '@/lib/plan-limits';

// Rendered per request so suspended pricing returns HTTP 404 while keeping the pricing view parked if billing is re-enabled later.
export const dynamic = 'force-dynamic';

export function generateMetadata({ params }: { params: LocaleParams }) {
  if (!readPublicBillingConfig()) notFound();
  return localizedPageMetadata(params, 'pricing', '/pricing');
}

export default async function PricingPage({ params }: Readonly<{ params: LocaleParams }>) {
  await resolvePageLocale(params);
  const billing = readPublicBillingConfig();
  if (!billing) notFound();
  return (
    <PageMessages page="pricing">
      <PricingPageView anonymousDaily={getAnonymousDailyLimit()} billing={billing} />
    </PageMessages>
  );
}
