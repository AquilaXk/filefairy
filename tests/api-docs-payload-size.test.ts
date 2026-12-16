import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from '#intl';
import { AppRouterContext, type AppRouterInstance } from 'next/dist/shared/lib/app-router-context.shared-runtime';
import { describe, expect, it } from 'vitest';
import ApiDocsPageView from '../src/components/pages/ApiDocsPageView';
import { testMessages } from './helpers/intl-messages';

const noop = () => undefined;
const STATIC_ROUTER: AppRouterInstance = { back: noop, forward: noop, refresh: noop, push: noop, replace: noop, prefetch: noop };

function markupOfJobsDocs(topic: 'jobs' | 'formats' | 'introduction'): string {
  return renderToStaticMarkup(
    createElement(NextIntlClientProvider, {
      locale: 'en',
      messages: testMessages('en'),
      timeZone: 'UTC',
      children: createElement(AppRouterContext.Provider, {
        value: STATIC_ROUTER,
        children: createElement(ApiDocsPageView, { topic }),
      }),
    })
  );
}

describe('API documentation response size', () => {
  it('keeps the jobs reference page bounded instead of expanding every nested schema inline', () => {
    const markup = markupOfJobsDocs('jobs');
    expect(markup).toContain('storageKey');
    expect(markup).toContain('targetFormat');
    expect(Buffer.byteLength(markup)).toBeLessThan(1_000_000);
  });

  it('keeps the other documentation pages far below the jobs payload', () => {
    for (const topic of ['formats', 'introduction'] as const) {
      expect(Buffer.byteLength(markupOfJobsDocs(topic)), topic).toBeLessThan(200_000);
    }
  });
});
