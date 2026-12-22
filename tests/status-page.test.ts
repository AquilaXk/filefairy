import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import StatusPageView from '../src/components/pages/StatusPageView';
import { buildPublicStatus, getPublicStatus, type PublicStatus } from '../src/lib/status/public-status';
import { headings, renderDom, select, visibleText } from './helpers/rendered-dom';
import type { TestLocale } from './helpers/intl-messages';

const OPERATIONAL: PublicStatus = buildPublicStatus({ redis: true, storage: true, worker: true }, new Date('2026-12-22T00:00:00Z'));

describe('the public status model', () => {
  it('reports operational when Redis, storage and a live worker answer', () => {
    expect(OPERATIONAL).toEqual({
      state: 'operational',
      components: [
        { id: 'website', state: 'operational' },
        { id: 'conversions', state: 'operational' },
        { id: 'storage', state: 'operational' },
      ],
      checkedAt: '2026-12-22T00:00:00.000Z',
    });
  });

  it('reports degraded while storage is up but no worker serves conversions, and unavailable when Redis or storage fails', () => {
    const noWorker = buildPublicStatus({ redis: true, storage: true, worker: false });
    expect(noWorker.state).toBe('degraded');
    expect(noWorker.components.find((component) => component.id === 'conversions')?.state).toBe('down');

    const noRedis = buildPublicStatus({ redis: false, storage: true, worker: true });
    expect(noRedis.state).toBe('unavailable');
    expect(noRedis.components.find((component) => component.id === 'conversions')?.state).toBe('down');

    const noStorage = buildPublicStatus({ redis: true, storage: false, worker: true });
    expect(noStorage.state).toBe('unavailable');
    expect(noStorage.components.find((component) => component.id === 'storage')?.state).toBe('down');
  });

  it('turns a failed probe into a down component instead of failing the page', async () => {
    const status = await getPublicStatus({
      redis: async () => true,
      storage: async () => {
        throw new Error('storage down');
      },
      worker: async () => false,
    });
    expect(status.state).toBe('unavailable');
    expect(status.components.find((component) => component.id === 'storage')?.state).toBe('down');
    expect(status.components.find((component) => component.id === 'website')?.state).toBe('operational');
  });
});

describe('the status page view', () => {
  it.each(['en', 'ko'] as TestLocale[])('renders the header and footer, one title, the overall state and three component rows in %s', (locale) => {
    const dom = renderDom(createElement(StatusPageView, { status: OPERATIONAL }), locale);
    expect(select(dom, 'header')).toHaveLength(1);
    expect(select(dom, 'footer')).toHaveLength(1);
    const main = select(dom, 'main', 'id', 'main-content');
    expect(main).toHaveLength(1);
    const pageHeadings = headings(main[0]);
    expect(pageHeadings[0]).toBe(locale === 'en' ? 'Service status' : '서비스 상태');
    expect(pageHeadings).toHaveLength(4);
    expect(select(dom, 'p', 'role', 'status')).toHaveLength(1);
    expect(visibleText(main[0])).toContain(locale === 'en' ? 'Conversions' : '변환');
  });

  it('shows the unavailable state and down component labels', () => {
    const dom = renderDom(createElement(StatusPageView, { status: buildPublicStatus({ redis: false, storage: false, worker: false }) }), 'en');
    const main = select(dom, 'main', 'id', 'main-content')[0];
    expect(visibleText(select(dom, 'p', 'role', 'status')[0])).toBe('Service unavailable');
    expect(select(main, 'li')).toHaveLength(3);
    expect(visibleText(main)).toContain('Unavailable');
  });
});
