import { Loader2 } from 'lucide-react';
import { getTranslations } from '#intl/server';
import Header from '@/components/Header';
import Footer from '@/components/Footer';
import PageMessages from '@/i18n/PageMessages';

/** The dashboard placeholder while the page and its session check load, in place of the page the visitor came from. */
export default async function DashboardLoading() {
  const t = await getTranslations('dashboard');
  return (
    <PageMessages page="dashboard">
      <div className="min-h-screen flex flex-col">
        <Header />
        <main
          id="main-content"
          className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 lg:px-8 py-8 sm:py-12"
        >
          <div aria-busy="true" className="py-20 flex flex-col items-center justify-center gap-3">
            <h1 className="text-2xl text-ink">{t('header.heading')}</h1>
            <output aria-live="polite" className="flex flex-col items-center justify-center gap-3">
              <Loader2 aria-hidden="true" className="w-7 h-7 animate-spin text-accent-ink" />
              <span className="text-sm text-ink-2">{t('loading')}</span>
            </output>
          </div>
        </main>
        <Footer />
      </div>
    </PageMessages>
  );
}
