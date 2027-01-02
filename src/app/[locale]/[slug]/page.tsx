import type { Metadata } from 'next';
import { notFound, permanentRedirect } from 'next/navigation';
import { getTranslations } from '#intl/server';
import ConverterPageView, { type ConverterPageServerMeta } from '@/components/pages/ConverterPageView';
import { localizeSlugCopy } from '@/components/converter/slug-copy';
import PageMessages from '@/i18n/PageMessages';
import { breadcrumbJsonLd, localeAlternates, socialMetadata } from '@/i18n/metadata';
import { getPathname } from '@/i18n/navigation';
import { resolvePageLocale } from '@/i18n/page';
import type { AppLocale } from '@/i18n/routing';
import { otherFormats } from '@/lib/format-aliases';
import { FORMAT_REGISTRY } from '@/lib/registry';
import { REGISTRY_STATS } from '@/lib/registry-stats';
import { aliasRedirectSlug, offersConversion, parseConverterSlug, type ParsedSlug } from '@/lib/slug-parser';
import { getAnonymousDailyLimit } from '@/lib/plan-limits';
import { websiteCaptureEnabled } from '@/lib/capture/capture-enabled';

interface ConverterPageProps {
  params: Promise<{ locale: string; slug: string }>;
}

function isWebsiteCaptureSlug(parsed: ParsedSlug): boolean {
  return parsed.copy.kind === 'saveWebsiteAsPdf' || parsed.copy.kind === 'websiteScreenshot';
}

/** The parsed slug of a page of the site; another name of a format is answered 308 to the page of its canonical name, and a path the site offers no page at 404. */
function pageSlug(slug: string, locale: AppLocale): ParsedSlug {
  const parsed = parseConverterSlug(slug);
  if (parsed) {
    if (!websiteCaptureEnabled() && isWebsiteCaptureSlug(parsed)) notFound();
    return parsed;
  }
  const redirected = aliasRedirectSlug(slug);
  return redirected ? permanentRedirect(getPathname({ locale, href: `/${redirected}` })) : notFound();
}

export async function generateMetadata({ params }: ConverterPageProps): Promise<Metadata> {
  const { slug } = await params;
  const locale = await resolvePageLocale(params);
  const parsed = pageSlug(slug, locale);
  const [tSlug, tMeta] = await Promise.all([
    getTranslations({ locale, namespace: 'slugPages' }),
    getTranslations({ locale, namespace: 'meta.converter' }),
  ]);
  const copy = localizeSlugCopy(tSlug, parsed, locale);
  const title = tMeta('title', { title: copy.title });
  return {
    title,
    description: copy.description,
    alternates: localeAlternates(locale, parsed.canonicalPath),
    ...socialMetadata(locale, parsed.canonicalPath, title, copy.description),
  };
}

function buildConverterPageServerMeta(parsed: ParsedSlug): ConverterPageServerMeta {
  const srcKey = parsed.sourceFormat.toLowerCase();
  const tgtKey = parsed.targetFormat.toLowerCase();
  const targetForReverse = tgtKey !== 'any' ? tgtKey : srcKey;
  const sourceFormatRegistry = FORMAT_REGISTRY[srcKey];
  const convertFromTargets =
    parsed.isInfoPage || !sourceFormatRegistry ? [] : otherFormats(sourceFormatRegistry.targetFormats, [srcKey]);
  const convertToSources = parsed.isInfoPage
    ? []
    : otherFormats(
        Object.keys(FORMAT_REGISTRY).filter((key) => offersConversion(key, targetForReverse)),
        [targetForReverse]
      );
  const categoryId =
    parsed.copy.kind === 'format' && parsed.copy.name.kind === 'category' ? parsed.copy.name.id : undefined;
  const categoryFormatIds = categoryId
    ? REGISTRY_STATS.categories
        .find((entry) => entry.id === categoryId)
        ?.formats.map((fmt) => fmt.id)
    : undefined;
  return {
    totalFormatCount: REGISTRY_STATS.formatCount,
    convertFromTargets,
    convertToSources,
    categoryFormatIds,
  };
}

export default async function ConverterPage({ params }: Readonly<ConverterPageProps>) {
  const { slug } = await params;
  const locale = await resolvePageLocale(params);
  const parsed = pageSlug(slug, locale);
  const [serverMeta, tSlug] = await Promise.all([
    Promise.resolve(buildConverterPageServerMeta(parsed)),
    getTranslations({ locale, namespace: 'slugPages' }),
  ]);
  const copy = localizeSlugCopy(tSlug, parsed, locale);
  const breadcrumbLd = breadcrumbJsonLd(locale, [
    { name: 'FileFairy', pathname: '/' },
    { name: copy.title, pathname: parsed.canonicalPath },
  ]);
  return (
    <PageMessages
      page="converter"
      formatIds={[parsed.sourceFormat, parsed.targetFormat]}
      webAppJsonLd={parsed.isInfoPage ? undefined : { kind: 'converter', locale, parsed }}
    >
      {/* nosemgrep: typescript.react.security.audit.react-dangerouslysetinnerhtml.react-dangerouslysetinnerhtml -- server-generated Schema.org JSON-LD escaped via serializeJsonLd */}
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: breadcrumbLd }} />
      <ConverterPageView parsed={parsed} dailyLimit={getAnonymousDailyLimit()} serverMeta={serverMeta} />
    </PageMessages>
  );
}
