import JobBuilderPageView from '@/components/pages/JobBuilderPageView';
import PageMessages from '@/i18n/PageMessages';
import { localizedPageMetadata, resolvePageLocale, type LocaleParams } from '@/i18n/page';

export function generateMetadata({ params }: { params: LocaleParams }) {
  return localizedPageMetadata(params, 'jobBuilder', '/job-builder');
}

export default async function JobBuilderPage({ params }: Readonly<{ params: LocaleParams }>) {
  await resolvePageLocale(params);
  return (
    <PageMessages page="jobBuilder">
      <JobBuilderPageView />
    </PageMessages>
  );
}
