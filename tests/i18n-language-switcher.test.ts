import { createElement } from 'react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  usePathname: () => '/png-to-jpg',
  useSearchParams: () => new URLSearchParams('tab=register&error=oauth_denied'),
}));

import LanguageSwitcher from '../src/components/LanguageSwitcher';
import { attrOf, links, renderDom, select } from './helpers/rendered-dom';

const EXPECTED_LINKS = [
  { text: 'English', href: '/png-to-jpg?tab=register&error=oauth_denied' },
  { text: '한국어', href: '/ko/png-to-jpg?tab=register&error=oauth_denied' },
  { text: 'Español', href: '/es/png-to-jpg?tab=register&error=oauth_denied' },
  { text: 'Deutsch', href: '/de/png-to-jpg?tab=register&error=oauth_denied' },
  { text: 'Français', href: '/fr/png-to-jpg?tab=register&error=oauth_denied' },
];

/** The language selector opens the same page, query included, in each language. */
describe('the language selector', () => {
  it('links the current page in every language and keeps its query', () => {
    expect(links(renderDom(createElement(LanguageSwitcher), 'en'))).toEqual(EXPECTED_LINKS);
  });

  it('links English at its unprefixed URL from every non-default locale, so the link answers without a redirect', () => {
    for (const locale of ['ko', 'es', 'de', 'fr'] as const) {
      expect(links(renderDom(createElement(LanguageSwitcher), locale)), locale).toEqual(EXPECTED_LINKS);
    }
  });

  it('renders a closed upward popover button with five hidden SSR hrefLang links, flush rows, and a bottom pointer', () => {
    const dom = renderDom(createElement(LanguageSwitcher), 'es');
    const [trigger] = select(dom, 'button', 'aria-expanded', 'false');
    expect(trigger).toBeDefined();
    expect(attrOf(trigger, 'aria-label')).toBe('Idioma: Español');
    expect(attrOf(trigger, 'class')).toContain('bg-transparent');
    expect(attrOf(trigger, 'class')).toContain('font-normal');

    const [panel] = select(dom, 'div', 'hidden', '');
    expect(panel).toBeDefined();
    expect(attrOf(panel, 'class')).toContain('bottom-full');
    expect(attrOf(panel, 'class')).toContain('left-1/2 -translate-x-1/2');
    expect(attrOf(panel, 'class')).toContain('md:right-0');
    expect(attrOf(panel, 'class')).toContain('min-w-[170px]');
    expect(attrOf(panel, 'class')).not.toContain('overflow-y-auto');

    const scrollContainers = select(panel, 'div').filter((node) => attrOf(node, 'class')?.includes('overflow-y-auto'));
    expect(scrollContainers).toHaveLength(1);
    expect(attrOf(scrollContainers[0], 'class')).toContain('py-2');
    expect(attrOf(scrollContainers[0], 'class')).toContain('max-h-[max(4rem,calc(100dvh-8.5rem))]');

    const pointerSvgs = select(panel, 'svg').filter(
      (svg) => attrOf(svg, 'width') === '16' && attrOf(svg, 'height') === '9'
    );
    expect(pointerSvgs).toHaveLength(1);
    expect(attrOf(pointerSvgs[0], 'aria-hidden')).toBe('true');
    expect(attrOf(pointerSvgs[0], 'class')).toContain('md:right-2');
    const pointerPaths = select(pointerSvgs[0], 'path');
    expect(pointerPaths).toHaveLength(2);
    expect(attrOf(pointerPaths[0], 'class')).toContain('forced-colors:fill-[Canvas]');
    expect(attrOf(pointerPaths[1], 'class')).toContain('forced-colors:stroke-[CanvasText]');

    const anchors = select(panel, 'a');
    expect(anchors.map((a) => ({ hrefLang: attrOf(a, 'hreflang'), lang: attrOf(a, 'lang'), current: attrOf(a, 'aria-current') }))).toEqual([
      { hrefLang: 'en', lang: 'en', current: null },
      { hrefLang: 'ko', lang: 'ko', current: null },
      { hrefLang: 'es', lang: 'es', current: 'true' },
      { hrefLang: 'de', lang: 'de', current: null },
      { hrefLang: 'fr', lang: 'fr', current: null },
    ]);

    for (const anchor of anchors) {
      expect(select(anchor, 'svg')).toHaveLength(0);
      expect(attrOf(anchor, 'class')).toContain('rounded-none');
      expect(attrOf(anchor, 'class')).toContain('focus-inset');
      expect(attrOf(anchor, 'class')).toContain('min-h-[38px] md:min-h-[32px]');
    }
    const activeAnchor = anchors.find((a) => attrOf(a, 'aria-current') === 'true');
    if (!activeAnchor) throw new Error('Expected active locale anchor');
    expect(attrOf(activeAnchor, 'class')).toContain('bg-rule/75');
    expect(attrOf(activeAnchor, 'class')).not.toContain('dark:');
    expect(attrOf(activeAnchor, 'class')).toContain('forced-colors:underline');
  });
});
