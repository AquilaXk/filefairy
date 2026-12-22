import StatusPageView from '@/components/pages/StatusPageView';
import PageMessages from '@/i18n/PageMessages';
import { localizedPageMetadata, resolvePageLocale, type LocaleParams } from '@/i18n/page';
import { getPublicStatus } from '@/lib/status/public-status';

// Read on each request: the page reports the live state of the dependencies, not the state at build time.
export const dynamic = 'force-dynamic';

export function generateMetadata({ params }: { params: LocaleParams }) {
  return localizedPageMetadata(params, 'status', '/status');
}

export default async function StatusPage({ params }: Readonly<{ params: LocaleParams }>) {
  await resolvePageLocale(params);
  const status = await getPublicStatus();
  return (
    <PageMessages page="status">
      <StatusPageView status={status} />
    </PageMessages>
  );
}
