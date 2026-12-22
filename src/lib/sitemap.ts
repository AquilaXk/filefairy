import type { MetadataRoute } from 'next';
import { API_DOC_SUBPAGES, apiDocsHref } from '@/components/api-docs/topics';
import { siteMetadataBase } from '@/i18n/metadata';
import { getPathname } from '@/i18n/navigation';
import { routing } from '@/i18n/routing';
import { CATEGORY_WORDS } from '@/lib/category-words';
import { websiteCaptureEnabled } from '@/lib/capture/capture-enabled';
import { COMPRESSED_IMAGE_FORMATS } from '@/lib/image-compression';
import { MERGE_FORMATS } from '@/lib/jobs/graph-operations';
import { OPTIMIZABLE_FORMATS } from '@/lib/jobs/optimize-formats';
import { PUBLIC_DEFAULT_ORIGIN } from '@/lib/public-origin';
import { FORMAT_REGISTRY } from '@/lib/registry';
import { INFO_PAGE_MAP, PAGE_TOOL_SLUGS } from '@/lib/slug-info-pages';
import { parseConverterSlug } from '@/lib/slug-parser';

/** Maximum number of URLs in one sitemap file; larger catalogues split into indexed chunks. */
export const SITEMAP_CHUNK_SIZE = 2_000;

/** Sitemap files change with the runtime capture kill-switch; the edge may reuse them briefly. */
export const SITEMAP_CACHE_HEADERS = {
  'Content-Type': 'application/xml',
  'Cache-Control': 'public, max-age=0, s-maxage=300, stale-while-revalidate=600',
};

const XML_DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>\n';
const SITEMAP_NAMESPACE = 'http://www.sitemaps.org/schemas/sitemap/0.9';
const XHTML_NAMESPACE = 'http://www.w3.org/1999/xhtml';

/** Public top-level pages under `src/app/[locale]` (excluding session/auth/redirect routes `/dashboard`, `/account`, `/auth`). */
const PUBLIC_STATIC_PATHS = [
  '/',
  '/api-docs',
  ...API_DOC_SUBPAGES.map((topic) => apiDocsHref(topic.slug)),
  '/job-builder',
  '/pricing',
  '/status',
  '/privacy',
  '/terms',
  '/acceptable-use',
  '/dpa',
] as const;

const PUBLIC_STATIC_PATH_SET: ReadonlySet<string> = new Set(PUBLIC_STATIC_PATHS);
const MAX_CACHED_SITEMAP_BUNDLES = 4;

interface CachedSitemapBundle {
  readonly origin: string;
  readonly canonicalPaths: readonly string[];
  readonly entryCount: number;
  readonly chunkCount: number;
  readonly indexXml: string;
  readonly chunkXmls: Array<string | undefined>;
}

const canonicalPathsCache: Partial<Record<'0' | '1', readonly string[]>> = {};
const sitemapBundleCache = new Map<string, CachedSitemapBundle>();

function routePriority(pathname: string): number {
  if (pathname === '/') return 1.0;
  return PUBLIC_STATIC_PATH_SET.has(pathname) ? 0.8 : 0.7;
}

function collectCanonicalPublicPaths(captureEnabled: boolean): readonly string[] {
  const key = captureEnabled ? '1' : '0';
  const cached = canonicalPathsCache[key];
  if (cached) return cached;

  const paths = new Set<string>(PUBLIC_STATIC_PATHS);

  const candidates: string[] = [
    ...Object.keys(INFO_PAGE_MAP),
    'pdf-ocr',
    'pdfa-converter',
    ...Object.values(PAGE_TOOL_SLUGS),
    ...Object.keys(CATEGORY_WORDS).map((word) => `${word}-converter`),
    ...Object.keys(FORMAT_REGISTRY).map((fmt) => `${fmt}-converter`),
    ...[...MERGE_FORMATS].map((fmt) => `merge-${fmt}`),
    ...[...OPTIMIZABLE_FORMATS, ...COMPRESSED_IMAGE_FORMATS].map((fmt) => `compress-${fmt}`),
    'save-website-as-pdf',
    'website-png-screenshot',
    'website-jpg-screenshot',
  ];

  for (const [src, def] of Object.entries(FORMAT_REGISTRY)) {
    for (const tgt of def.targetFormats) {
      candidates.push(`${src}-to-${tgt}`);
    }
  }

  for (const slug of candidates) {
    const parsed = parseConverterSlug(slug);
    if (!parsed || parsed.canonicalPath !== `/${slug}`) continue;
    if (!captureEnabled && (parsed.copy.kind === 'saveWebsiteAsPdf' || parsed.copy.kind === 'websiteScreenshot')) {
      continue;
    }
    paths.add(parsed.canonicalPath);
  }

  const resolved = [...paths];
  canonicalPathsCache[key] = resolved;
  return resolved;
}

export function getSitemapOrigin(): string {
  return siteMetadataBase()?.origin ?? PUBLIC_DEFAULT_ORIGIN;
}

function buildSitemapEntryRange(
  origin: string,
  canonicalPaths: readonly string[],
  startEntry: number,
  endEntry: number
): MetadataRoute.Sitemap {
  const localeCount = routing.locales.length;
  const clampedStart = Math.max(0, startEntry);
  const clampedEnd = Math.min(canonicalPaths.length * localeCount, endEntry);
  if (clampedStart >= clampedEnd) return [];

  const firstPathIndex = Math.floor(clampedStart / localeCount);
  const lastPathIndex = Math.floor((clampedEnd - 1) / localeCount);
  const entries: MetadataRoute.Sitemap = [];

  for (let pathIndex = firstPathIndex; pathIndex <= lastPathIndex; pathIndex += 1) {
    const pathname = canonicalPaths[pathIndex];
    const urlsByLocale = routing.locales.map((locale) => [
      locale,
      `${origin}${getPathname({ locale, href: pathname })}`,
    ] as const);
    const defaultUrl = urlsByLocale.find(([locale]) => locale === routing.defaultLocale)![1];
    const languages: Record<string, string> = {
      ...Object.fromEntries(urlsByLocale),
      'x-default': defaultUrl,
    };
    const priority = routePriority(pathname);

    const baseIndex = pathIndex * localeCount;
    for (let localeIndex = 0; localeIndex < localeCount; localeIndex += 1) {
      const globalIndex = baseIndex + localeIndex;
      if (globalIndex < clampedStart || globalIndex >= clampedEnd) continue;
      entries.push({
        url: urlsByLocale[localeIndex][1],
        changeFrequency: 'weekly',
        priority,
        alternates: { languages },
      });
    }
  }

  return entries;
}

function getSitemapBundle(): CachedSitemapBundle {
  const origin = getSitemapOrigin();
  const captureEnabled = websiteCaptureEnabled();
  const cacheKey = `${origin}\0${captureEnabled ? '1' : '0'}`;
  const existing = sitemapBundleCache.get(cacheKey);
  if (existing) {
    sitemapBundleCache.delete(cacheKey);
    sitemapBundleCache.set(cacheKey, existing);
    return existing;
  }

  const canonicalPaths = collectCanonicalPublicPaths(captureEnabled);
  const entryCount = canonicalPaths.length * routing.locales.length;
  const chunkCount = sitemapChunkCount(entryCount);
  const bundle: CachedSitemapBundle = {
    origin,
    canonicalPaths,
    entryCount,
    chunkCount,
    indexXml: renderSitemapIndex(origin, chunkCount),
    chunkXmls: new Array<string | undefined>(chunkCount),
  };

  if (sitemapBundleCache.size >= MAX_CACHED_SITEMAP_BUNDLES) {
    const oldestKey = sitemapBundleCache.keys().next().value;
    if (oldestKey !== undefined) sitemapBundleCache.delete(oldestKey);
  }
  sitemapBundleCache.set(cacheKey, bundle);
  return bundle;
}

/** Returns the memoized `<sitemapindex>` XML for the current origin and runtime capture flag without materializing URL entries. */
export function getSitemapIndexXml(): string {
  return getSitemapBundle().indexXml;
}

/** Returns the memoized `<urlset>` XML for `chunkIndex`, or `null` when out of range; builds only the requested chunk lazily. */
export function getSitemapChunkXml(chunkIndex: number): string | null {
  const bundle = getSitemapBundle();
  if (!Number.isSafeInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= bundle.chunkCount) {
    return null;
  }
  let xml = bundle.chunkXmls[chunkIndex];
  if (xml === undefined) {
    const start = chunkIndex * SITEMAP_CHUNK_SIZE;
    const slice = buildSitemapEntryRange(bundle.origin, bundle.canonicalPaths, start, start + SITEMAP_CHUNK_SIZE);
    xml = renderSitemapUrlSet(slice);
    bundle.chunkXmls[chunkIndex] = xml;
  }
  return xml;
}

/** Every public URL with its localized hreflang alternates, rendered per request from the runtime capture flag. */
export function buildSitemapEntries(): MetadataRoute.Sitemap {
  const origin = getSitemapOrigin();
  const canonicalPaths = collectCanonicalPublicPaths(websiteCaptureEnabled());
  return buildSitemapEntryRange(origin, canonicalPaths, 0, canonicalPaths.length * routing.locales.length);
}

export function sitemapChunkCount(entryCount: number): number {
  return Math.ceil(entryCount / SITEMAP_CHUNK_SIZE);
}

export function sitemapChunkEntries(
  entries: MetadataRoute.Sitemap,
  chunkIndex: number
): MetadataRoute.Sitemap {
  const start = chunkIndex * SITEMAP_CHUNK_SIZE;
  return entries.slice(start, start + SITEMAP_CHUNK_SIZE);
}

export function renderSitemapIndex(origin: string, chunkCount: number): string {
  const parts: string[] = [`${XML_DECLARATION}<sitemapindex xmlns="${SITEMAP_NAMESPACE}">\n`];
  for (let index = 0; index < chunkCount; index += 1) {
    parts.push(`<sitemap>\n<loc>${origin}/sitemap/${index}.xml</loc>\n</sitemap>\n`);
  }
  parts.push('</sitemapindex>\n');
  return parts.join('');
}

export function renderSitemapUrlSet(entries: MetadataRoute.Sitemap): string {
  const hasAlternates = entries.some((item) => Object.keys(item.alternates?.languages ?? {}).length > 0);
  const parts: string[] = [
    `${XML_DECLARATION}<urlset xmlns="${SITEMAP_NAMESPACE}"`,
    hasAlternates ? ` xmlns:xhtml="${XHTML_NAMESPACE}">\n` : '>\n',
  ];
  for (const item of entries) {
    parts.push('<url>\n', `<loc>${item.url}</loc>\n`);
    for (const [language, href] of Object.entries(item.alternates?.languages ?? {})) {
      parts.push(`<xhtml:link rel="alternate" hreflang="${language}" href="${href}" />\n`);
    }
    if (item.changeFrequency) {
      parts.push(`<changefreq>${item.changeFrequency}</changefreq>\n`);
    }
    if (typeof item.priority === 'number') {
      parts.push(`<priority>${item.priority}</priority>\n`);
    }
    parts.push('</url>\n');
  }
  parts.push('</urlset>\n');
  return parts.join('');
}
