import { Loader2 } from 'lucide-react';
import { getTranslations } from '#intl/server';
import Header from '@/components/Header';
import Footer from '@/components/Footer';
import PageMessages from '@/i18n/PageMessages';

/** The sign-in family's placeholder while the next page of the route loads, so the previous page never stands in its place. */
export default async function AuthLoading() {
  const t = await getTranslations('auth');
  return (
    <PageMessages page="auth">
      <div className="min-h-screen flex flex-col">
        <Header />
        <main id="main-content" className="flex-1 flex items-start justify-center pt-8 pb-12 px-6">
          <div aria-busy="true" className="bg-surface max-w-md w-full border border-rule p-6">
            <div aria-hidden="true" className="mx-auto h-7 w-28 rounded-xs bg-sunken animate-pulse" />
            <div aria-hidden="true" className="mt-6 space-y-4">
              <div className="h-8 w-full rounded-xs bg-sunken animate-pulse" />
              <div className="h-8 w-full rounded-xs bg-sunken animate-pulse" />
              <div className="h-8 w-full rounded-xs bg-sunken animate-pulse" />
            </div>
            <output aria-live="polite" className="py-6 flex items-center justify-center">
              <Loader2 aria-hidden="true" className="w-6 h-6 animate-spin text-accent-ink" />
              <span className="sr-only">{t('loading')}</span>
            </output>
          </div>
        </main>
        <Footer />
      </div>
    </PageMessages>
  );
}
