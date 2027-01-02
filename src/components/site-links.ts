import type { ComponentProps } from 'react';
import type { Link } from '@/i18n/navigation';
import type { AppLocale } from '@/i18n/routing';
import { REFUND_POLICY_SECTION_ID } from '@/lib/legal/documents';

type Href = ComponentProps<typeof Link>['href'];

/** A link of the site chrome: its label is `siteLinks.<key>` in the messages. */
export interface SiteLink {
  key: string;
  href: Href;
}

export interface ToolGroup {
  key: 'converters' | 'pdfTools' | 'archives' | 'compressImages' | 'websiteCapture' | 'utilities';
  links: readonly SiteLink[];
}

export const TOOL_GROUPS = [
  {
    key: 'converters',
    links: [
      { key: 'pdfConverter', href: '/pdf-converter' },
      { key: 'imageConverter', href: '/image-converter' },
      { key: 'videoConverter', href: '/video-converter' },
      { key: 'audioConverter', href: '/audio-converter' },
      { key: 'archiveConverter', href: '/archive-converter' },
      { key: 'spreadsheetConverter', href: '/spreadsheet-converter' },
    ],
  },
  {
    key: 'pdfTools',
    links: [
      { key: 'convertToPdfA', href: '/pdfa-converter' },
      { key: 'compressPdf', href: '/compress-pdf' },
      { key: 'mergePdf', href: '/merge-pdf' },
      { key: 'splitPdf', href: '/split-pdf' },
      { key: 'rotatePdf', href: '/rotate-pdf' },
      { key: 'extractPdfPages', href: '/extract-pdf-pages' },
      { key: 'deletePdfPages', href: '/delete-pdf-pages' },
      { key: 'reorderPdfPages', href: '/reorder-pdf-pages' },
      { key: 'protectPdf', href: '/protect-pdf' },
      { key: 'unlockPdf', href: '/unlock-pdf' },
      { key: 'watermarkPdf', href: '/watermark-pdf' },
      { key: 'signPdf', href: '/sign-pdf' },
      { key: 'verifyPdfSignature', href: '/verify-pdf-signature' },
      { key: 'redactPdf', href: '/redact-pdf' },
      { key: 'pageNumbersPdf', href: '/add-pdf-page-numbers' },
      { key: 'cropPdf', href: '/crop-pdf' },
      { key: 'nupPdf', href: '/nup-pdf' },
      { key: 'flattenPdf', href: '/flatten-pdf' },
      { key: 'linearizePdf', href: '/linearize-pdf' },
      { key: 'repairPdf', href: '/repair-pdf' },
      { key: 'pdfOcr', href: '/pdf-ocr' },
    ],
  },
  {
    key: 'archives',
    links: [
      { key: 'archiveCreate', href: '/create-zip-archive' },
      { key: 'archiveExtract', href: '/extract-zip-archive' },
    ],
  },
  {
    key: 'compressImages',
    links: [
      { key: 'compressPng', href: '/compress-png' },
      { key: 'compressJpg', href: '/compress-jpg' },
    ],
  },
  {
    key: 'websiteCapture',
    links: [
      { key: 'saveWebsiteAsPdf', href: '/save-website-as-pdf' },
      { key: 'websitePngScreenshot', href: '/website-png-screenshot' },
      { key: 'websiteJpgScreenshot', href: '/website-jpg-screenshot' },
    ],
  },
  {
    key: 'utilities',
    links: [
      { key: 'resizeImage', href: '/resize-image' },
      { key: 'cropImage', href: '/crop-image' },
      { key: 'removeExif', href: '/remove-exif' },
      { key: 'trimVideo', href: '/trim-video' },
      { key: 'trimAudio', href: '/trim-audio' },
      { key: 'extractAudio', href: '/extract-audio' },
      { key: 'editMetadata', href: '/edit-metadata' },
      { key: 'createThumbnail', href: '/create-thumbnail' },
      { key: 'mediaPackage', href: '/package-media' },
      { key: 'watermarkImage', href: '/watermark-image' },
      { key: 'watermarkVideo', href: '/watermark-video' },
    ],
  },
] as const satisfies readonly ToolGroup[];

export type ToolGroupKey = (typeof TOOL_GROUPS)[number]['key'];

/** A tool group by its key, so a menu names the group it shows and does not depend on the order of TOOL_GROUPS. */
export const TOOL_GROUP_BY_KEY = Object.fromEntries(TOOL_GROUPS.map((group) => [group.key, group])) as {
  readonly [K in ToolGroupKey]: Extract<(typeof TOOL_GROUPS)[number], { key: K }>;
};

export const TOOL_ROUTES = [
  ...TOOL_GROUPS[0].links,
  ...TOOL_GROUPS[1].links,
  ...TOOL_GROUPS[2].links,
  ...TOOL_GROUPS[3].links,
  ...TOOL_GROUPS[4].links,
  ...TOOL_GROUPS[5].links,
] as const satisfies readonly SiteLink[];

/** Tool groups visible in navigation menus: website capture drops out when `CAPTURE_WEBSITE_ENABLED=false`. */
export function toolGroupsFor(websiteCaptureEnabled: boolean): readonly ToolGroup[] {
  return websiteCaptureEnabled ? TOOL_GROUPS : TOOL_GROUPS.filter((group) => group.key !== 'websiteCapture');
}

/** Flat list of visible tool navigation routes under the active capture kill-switch. */
export function toolRoutesFor(websiteCaptureEnabled: boolean): readonly SiteLink[] {
  return toolGroupsFor(websiteCaptureEnabled).flatMap((group) => group.links);
}

export const PRIMARY_LINKS = [
  { key: 'formats', href: { pathname: '/', hash: 'format-catalog' } },
  { key: 'apiDocs', href: '/api-docs' },
  { key: 'jobBuilder', href: '/job-builder' },
  { key: 'dashboard', href: '/dashboard' },
] as const satisfies readonly SiteLink[];

/** The primary links a visitor can use: the dashboard is for a signed-in person only. */
export function primaryLinksFor(signedIn: boolean): Array<(typeof PRIMARY_LINKS)[number]> {
  return PRIMARY_LINKS.filter((item) => signedIn || item.key !== 'dashboard');
}

/** What the mobile menu's collapsed API group holds. */
export const API_LINKS = [
  { key: 'apiDocs', href: '/api-docs' },
  { key: 'jobBuilder', href: '/job-builder' },
  { key: 'apiKeys', href: '/dashboard/api-keys' },
] as const satisfies readonly SiteLink[];

export interface FooterColumn {
  key: string;
  links: readonly SiteLink[];
}

/** The footer's columns: each heading is `footer.columns.<key>`. */
export const FOOTER_COLUMNS = [
  {
    key: 'company',
    links: [
      { key: 'aboutUs', href: '/about' },
      { key: 'security', href: '/security' },
    ],
  },
  {
    key: 'resources',
    links: [
      { key: 'formats', href: { pathname: '/', hash: 'format-catalog' } },
      { key: 'apiDocs', href: '/api-docs' },
      { key: 'jobBuilder', href: '/job-builder' },
      { key: 'status', href: '/status' },
    ],
  },
  {
    key: 'legal',
    links: [
      { key: 'privacy', href: '/privacy' },
      { key: 'terms', href: '/terms' },
      { key: 'acceptableUse', href: '/acceptable-use' },
      { key: 'dpa', href: '/dpa' },
      { key: 'accessibility', href: '/accessibility' },
    ],
  },
  {
    key: 'contact',
    links: [{ key: 'contact', href: '/contact' }],
  },
] as const satisfies readonly FooterColumn[];

/** Where a footer link goes in `locale`: the refund policy is a section of the terms, found by the anchor its heading has in that language. */
export function footerHrefOf(link: SiteLink, locale: AppLocale): Href {
  return link.key === 'refunds' ? { pathname: '/terms', hash: REFUND_POLICY_SECTION_ID[locale] } : link.href;
}
