import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { trackRuntimeErrors } from './helpers';

const AUDIT_ROUTES = [
  '/',
  '/png-to-webp',
  '/pricing',
  '/api-docs',
  '/auth',
  '/ko',
  '/job-builder',
  '/sign-pdf',
  '/redact-pdf',
  '/edit-metadata',
  '/create-thumbnail',
] as const;
const VIEWPORTS = [
  { name: 'desktop-1440', width: 1440, height: 900 },
  { name: 'laptop-1024', width: 1024, height: 768 },
  { name: 'tablet-768', width: 768, height: 1024 },
  { name: 'mobile-390', width: 390, height: 844 },
] as const;
const THEMES = ['light', 'dark'] as const;
const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] as const;

test.describe('Real-browser WCAG 2.2 AA accessibility and keyboard navigation', () => {
  for (const theme of THEMES) {
    for (const viewport of VIEWPORTS) {
      test(`audits all core routes (${theme}, ${viewport.width}x${viewport.height}) with zero axe violations`, async ({ page }) => {
        const tracker = trackRuntimeErrors(page);
        await page.setViewportSize({ width: viewport.width, height: viewport.height });
        await page.emulateMedia({ colorScheme: theme });
        await page.addInitScript((mode) => {
          window.localStorage.setItem('theme', mode);
        }, theme);

        const allViolations: Array<{
          route: string;
          theme: string;
          viewport: string;
          id: string;
          impact: string | null | undefined;
          nodes: Array<{
            target: unknown;
            html: string;
            failureSummary: string | undefined;
          }>;
        }> = [];

        for (const route of AUDIT_ROUTES) {
          await page.goto(route, { waitUntil: 'domcontentloaded' });
          await expect(page.locator('#main-content')).toBeVisible();
          await expect
            .poll(() =>
              page.evaluate(() => document.documentElement.classList.contains('dark'))
            )
            .toBe(theme === 'dark');

          const results = await new AxeBuilder({ page })
            .withTags([...AXE_TAGS])
            .analyze();

          for (const v of results.violations) {
            allViolations.push({
              route,
              theme,
              viewport: viewport.name,
              id: v.id,
              impact: v.impact,
              nodes: v.nodes.slice(0, 5).map((n) => ({
                target: n.target,
                html: n.html.slice(0, 160),
                failureSummary: n.failureSummary,
              })),
            });
          }
        }
        expect(allViolations, JSON.stringify(allViolations, null, 2)).toEqual([]);
        tracker.assertClean();
      });
    }
  }

  for (const viewport of [VIEWPORTS[0], VIEWPORTS[3]]) {
    test(`keyboard Tab advances focus cleanly without traps (${viewport.width}px)`, async ({ page }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await page.goto('/');
      await expect(page.locator('#main-content')).toBeVisible();

      const visited = new Set<string>();
      for (let i = 0; i < 8; i += 1) {
        await page.keyboard.press('Tab');
        const tag = await page.evaluate(() => {
          const el = document.activeElement as HTMLElement | null;
          if (!el || el === document.body) return 'BODY';
          const label = el.getAttribute('aria-label') || el.textContent?.trim() || el.id || '';
          return `${el.tagName}:${label.slice(0, 40)}`;
        });
        expect(tag).not.toBe('BODY');
        visited.add(tag);
      }
      expect(visited.size).toBeGreaterThanOrEqual(4);
    });
  }
});
