#!/usr/bin/env node
// Asks a running server (`next start` of the build, or the web image) for paths the site does and does not offer, and requires
// the answers a visitor and a crawler get: 404 with a robots noindex tag and the 404 page's own title for a path the site
// offers no page at, in English and under /ko, whether it has one segment or several, and 200 without one for a page that
// exists (docs/policy-decisions.md, entry 145). The tests of the slug page call its functions; this is the one check that goes
// through the server, where a page that wraps notFound() in a boundary, a route that shadows the catch-all, or a rewrite of the
// locale middleware that changes the path would answer 200. A route behind the session gate must send a visitor without a
// session to the login page: 307 with that Location header before it renders, or 200 with Next's meta refresh to the same
// page after a loading boundary has streamed its skeleton; a 200 that renders the route instead is a failure. The API behind
// the dashboard (`/api/keys`) must refuse the same visitor with 401.
//
//   node scripts/check-built-statuses.mjs <base url>

import { readFileSync } from 'node:fs';

const [baseUrl] = process.argv.slice(2);
const REQUEST_TIMEOUT_MS = 15_000;

const LOCALES = ['en', 'ko', 'es', 'de', 'fr'];
const messages = Object.fromEntries(
  LOCALES.map((locale) => [locale, JSON.parse(readFileSync(new URL(`../messages/${locale}.json`, import.meta.url), 'utf8')).meta])
);
const localeOf = (path) => {
  const first = path.split('/')[1]?.toLowerCase();
  return LOCALES.includes(first) ? first : 'en';
};

/** A path the site offers no page at: 404, noindex, and the 404 page's own title in the language of the path, not the layout's. */
const notFound = (path) => ({ path, status: 404, noindex: true, title: messages[localeOf(path)].notFound.title });
const badRequest = (path) => ({ path, status: 400 });
const page = (path, status = 200) => ({ path, status, noindex: false });
const api = (path, status) => ({ path, status });
const redirect = (path, location) => ({ path, status: 307, location, noindex: false });
/**
 * A page behind the session gate. Before its loading boundary existed the server answered 307 with Location; now that the
 * boundary streams the skeleton first (`src/app/[locale]/dashboard/loading.tsx`), the request answers 200 and the redirect
 * travels as Next's meta refresh. Both direct the visitor to the same login page, and a 200 without it fails.
 */
const guarded = (path, location) => ({ path, statuses: [200, 307], redirectTo: location, noindex: false });

/**
 * The routes of the app that are pages of their own: the public pages answer 200, the account page redirects to the
 * dashboard, and the dashboard sends a visitor without a session to the login page (`src/lib/auth/session-gate.ts`).
 */
const PAGES = ['/api-docs', '/auth', '/status', '/ko/status'];
const GUARDED = ['/dashboard', '/dashboard/api-keys'];
const ACCOUNT = '/account';
const ACCOUNT_TARGET = '/dashboard';
const LOGIN_PATH = '/auth';

const EXPECTED = [
  notFound('/nonexistent-page-xyz'),
  notFound('/foo/bar'),
  notFound('/pdf-to-jpg/extra'),
  notFound('/pdf-to-jpg%20'),
  notFound('/%09pdf-to-jpg'),
  notFound('/en/pdf-to-jpg%20'),
  notFound('/foo.html'),
  notFound('/wp-login.php'),
  notFound('/.env'),
  notFound('/.git/config'),
  notFound('/api'),
  notFound('/unit-converter'),
  notFound('/lbs-to-kg'),
  notFound('/pricing'),
  notFound('/ko/pricing'),
  notFound('/ko/unit-converter'),
  notFound('/ko/nonexistent-page-xyz'),
  notFound('/ko/foo/bar'),
  notFound('/ko/robots.txt'),
  notFound('/ko/sitemap.xml'),
  notFound('/ko/pdf-to-jpg%20'),
  notFound('/KO/pdf-to-jpg%20'),
  badRequest('/%E0%A4%A'),
  badRequest('/ko/%E0%A4%A'),
  badRequest('/en/%E0%A4%A'),
  badRequest('/pdf-to-jpg%E0%A4%A'),
  badRequest('/%c0%ae%c0%ae/etc'),
  badRequest('/ko/%c0%ae'),
  page('/robots.txt'),
  page('/sitemap.xml'),
  page('/pdf-to-jpg'),
  page('/ko/pdf-to-jpg'),
  ...PAGES.map((path) => page(path)),
  redirect(ACCOUNT, ACCOUNT_TARGET),
  ...GUARDED.map((path) => guarded(path, LOGIN_PATH)),
  api('/api/keys', 401),
  ...[...PAGES, ACCOUNT, ...GUARDED].map((path) => notFound(`${path}/x`)),
];

function fail(lines) {
  for (const line of lines) console.error(line);
  process.exit(1);
}

if (!baseUrl) fail(['usage: check-built-statuses.mjs <base url>']);

function attributes(tag) {
  return Object.fromEntries([...tag.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, name, value]) => [name.toLowerCase(), value]));
}

function isNoindex(headers, html) {
  const robots = [...html.matchAll(/<meta\b[^>]*>/g)].map(([tag]) => attributes(tag)).filter((meta) => meta.name?.toLowerCase() === 'robots');
  const directives = [headers.get('x-robots-tag') ?? '', ...robots.map((meta) => meta.content ?? '')];
  return directives.some((directive) => /\bnoindex\b/i.test(directive));
}

/** The URL a `<meta http-equiv="refresh">` sends the browser to, as Next.js writes it for a redirect after a streamed shell. */
function metaRefreshTarget(html) {
  for (const [tag] of html.matchAll(/<meta\b[^>]*>/g)) {
    const meta = attributes(tag);
    if (meta['http-equiv']?.toLowerCase() !== 'refresh') continue;
    const match = /^\s*\d+\s*;\s*url\s*=\s*['"]?([^'"\s;]+)['"]?\s*$/i.exec(meta.content ?? '');
    if (match) return match[1];
  }
  return undefined;
}

async function answerOf(path) {
  const response = await fetch(new URL(path, baseUrl), { redirect: 'manual', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  const html = await response.text();
  return {
    status: response.status,
    location: response.headers.get('location') ?? undefined,
    metaRefresh: metaRefreshTarget(html),
    title: /<title>([^<]*)<\/title>/.exec(html)?.[1],
    noindex: isNoindex(response.headers, html),
    html,
  };
}

/** What a path answered that differs from what it must, one phrase each. */
function faultsOf(expected, answer) {
  const faults = [];
  if (expected.statuses) {
    if (!expected.statuses.includes(answer.status)) {
      faults.push(`status ${answer.status}, expected ${expected.statuses.join(' or ')}`);
    } else if (answer.status === 307) {
      if (answer.location !== expected.redirectTo) faults.push(`location ${answer.location ?? '(missing)'}, expected ${expected.redirectTo}`);
    } else if (answer.metaRefresh !== expected.redirectTo) {
      faults.push(`meta refresh ${answer.metaRefresh ?? '(missing)'}, expected ${expected.redirectTo}`);
    }
  } else if (answer.status !== expected.status) {
    faults.push(`status ${answer.status}, expected ${expected.status}`);
  }
  if (expected.location !== undefined && answer.location !== expected.location) {
    faults.push(`location ${answer.location ?? '(missing)'}, expected ${expected.location}`);
  }
  if (expected.noindex !== undefined && answer.noindex !== expected.noindex) faults.push(`noindex ${answer.noindex}, expected ${expected.noindex}`);
  if (expected.title !== undefined && answer.title !== expected.title) faults.push(`title ${answer.title}, expected ${expected.title}`);
  const layoutTitle = messages[localeOf(expected.path)].site.title;
  if (expected.status === 404 && answer.html.includes(layoutTitle)) faults.push(`the document names the title of the layout "${layoutTitle}", which retitles the tab after load`);
  return faults;
}

const failures = [];
for (const expected of EXPECTED) {
  const answer = await answerOf(expected.path).catch((error) => fail([`${expected.path}: ${error.message}`]));
  const faults = faultsOf(expected, answer);
  if (faults.length > 0) failures.push(`${expected.path}: ${faults.join('; ')}`);
}
if (failures.length > 0) fail(failures);
console.log(`${EXPECTED.length} paths answered as a visitor and a crawler need on ${new URL(baseUrl).origin}`);
