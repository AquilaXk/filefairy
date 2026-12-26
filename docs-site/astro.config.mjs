// @ts-check
import { defineConfig } from "astro/config";
import starlight from "@astrojs/starlight";
import internalLinks from "./src/integrations/internal-links.mjs";
import rehypeBasePath from "./src/integrations/rehype-base-path.mjs";
import rehypeTableWrap from "./src/integrations/rehype-table-wrap.mjs";
import { codeBlockLocale } from "./src/data/code-block-locale";

// Canonical GitHub Pages project URL. The site is served under /filefairy, so
// Starlight, raw head assets, and Markdown links all emit the /filefairy prefix.
const SITE_ORIGIN = "https://aquilaxk.github.io";
const BASE_PATH = "/filefairy";
const SITE_URL = `${SITE_ORIGIN}${BASE_PATH}`;

// NOTE: the WebSite / SoftwareApplication JSON-LD deliberately does NOT live here.
// Google only reads site-name markup from the home page of a site, and a global
// `head` entry would replay one `#website` entity (with the root `url`) on every
// docs page and every locale. The markup is emitted once per locale home page from
// `src/components/SiteJsonLd.astro`.

export default defineConfig({
  site: SITE_ORIGIN,
  base: BASE_PATH,
  trailingSlash: "ignore",
  markdown: {
    rehypePlugins: [[rehypeBasePath, BASE_PATH], rehypeTableWrap],
  },
  // lightningcss merges animation-timeline into the `animation` shorthand,
  // which Chrome cannot parse, so the scroll-driven animations die silently.
  // Inline an empty PostCSS plugin list so Vite does not walk up to the repo root postcss.config.mjs.
  vite: { build: { cssMinify: "esbuild" }, css: { postcss: { plugins: [] } } },
  integrations: [
    starlight({
      title: "FileFairy",
      description:
        "Self-hostable open-source file conversion server with Docker, web app, HTTP API, SDKs, and MCP server.",
      tagline:
        "Self-hostable open-source file conversion server with Docker, web app, HTTP API, SDKs, and MCP server.",
      logo: {
        light: "./src/assets/logo-light.svg",
        dark: "./src/assets/logo-dark.svg",
        replacesTitle: false,
      },
      favicon: "/favicon.ico",
      customCss: [
        "./src/styles/fonts.css",
        "wanted-sans/fonts/webfonts/variable/split/WantedSansVariable.css",
        "./src/styles/custom.css",
        "./src/styles/site-theme.css",
      ],
      components: {
        Header: "./src/components/Header.astro",
        PageTitle: "./src/components/PageTitle.astro",
      },
      head: [
        // Google favicon guidelines: PNG at a multiple of 48px, exposed via rel="icon".
        { tag: "link", attrs: { rel: "icon", type: "image/png", sizes: "192x192", href: `${BASE_PATH}/favicon.png` } },
        // SVG wrapper embedding the 128x128 PNG icon for browsers that prefer SVG icons.
        { tag: "link", attrs: { rel: "icon", type: "image/svg+xml", href: `${BASE_PATH}/favicon.svg` } },
        // Opaque 180x180 PNG icon for iOS home screen bookmarks.
        { tag: "link", attrs: { rel: "apple-touch-icon", sizes: "180x180", href: `${BASE_PATH}/apple-touch-icon.png` } },
        { tag: "meta", attrs: { property: "og:image", content: `${SITE_URL}/og.png` } },
        { tag: "meta", attrs: { property: "og:image:width", content: "1200" } },
        { tag: "meta", attrs: { property: "og:image:height", content: "630" } },
        { tag: "meta", attrs: { property: "og:image:alt", content: "FileFairy self-hostable open-source file conversion server with Docker, web app, and HTTP API" } },
        { tag: "meta", attrs: { name: "twitter:card", content: "summary_large_image" } },
        { tag: "meta", attrs: { name: "twitter:image", content: `${SITE_URL}/og.png` } },
        { tag: "meta", attrs: { name: "twitter:image:alt", content: "FileFairy self-hostable open-source file conversion server with Docker, web app, and HTTP API" } },
        { tag: "meta", attrs: { name: "color-scheme", content: "light dark" } },
        { tag: "meta", attrs: { name: "theme-color", media: "(prefers-color-scheme: light)", content: "#faf9fe" } },
        { tag: "meta", attrs: { name: "theme-color", media: "(prefers-color-scheme: dark)", content: "#13121a" } },
      ],
      social: [
        { icon: "github", label: "GitHub", href: "https://github.com/AquilaXk/filefairy" },
      ],
      editLink: {
        baseUrl: "https://github.com/AquilaXk/filefairy/edit/main/docs-site/",
      },
      lastUpdated: true,
      expressiveCode: { getBlockLocale: ({ file }) => codeBlockLocale(file) },
      // Documentation locales: English at the site root and Korean under /ko.
      // The live web application supports five UI locales (en, ko, es, de, fr).
      defaultLocale: "root",
      locales: {
        root: { label: "English", lang: "en" },
        ko: { label: "한국어", lang: "ko" },
      },
      sidebar: [
        {
          label: "Getting Started",
          translations: { ko: "시작하기" },
          items: [
            { label: "Self-hosting", translations: { ko: "직접 운영하기" }, slug: "getting-started/self-hosting" },
            { label: "API", translations: { ko: "API" }, slug: "getting-started/api" },
            { label: "SDKs, CLI & MCP", translations: { ko: "SDK, CLI 및 MCP" }, slug: "getting-started/sdks-and-mcp" },
          ],
        },
        {
          label: "Reference",
          translations: { ko: "레퍼런스" },
          items: [
            { label: "Formats", translations: { ko: "포맷" }, slug: "reference/formats" },
            { label: "Architecture", translations: { ko: "아키텍처" }, slug: "reference/architecture" },
          ],
        },
        {
          label: "Project",
          translations: { ko: "프로젝트" },
          items: [
            { label: "Security and Privacy", translations: { ko: "보안과 개인정보" }, slug: "project/security" },
            { label: "License", translations: { ko: "라이선스" }, slug: "project/license" },
          ],
        },
      ],
    }),
    // Runs after Starlight has written the site: refuses a build with a broken internal link.
    internalLinks(),
  ],
});
