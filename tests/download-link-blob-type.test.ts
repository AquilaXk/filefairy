// @vitest-environment jsdom
import { act, createElement, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextIntlClientProvider } from '#intl';
import QueueItemRow from '../src/components/workbench/QueueItemRow';
import type { ConversionQueueItem } from '../src/lib/types';
import { testMessages } from './helpers/intl-messages';

/**
 * The download link of a finished row, as iOS WebKit meets it: a link to a typed blob (a PDF) is displayed there, a link to an
 * application/octet-stream blob is saved under the `download` name. The typed result URL stays the one the queue owns and frees.
 */

const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);

/** Object URLs of this test: what each one holds, and which are freed. */
const blobs = new Map<string, Blob>();
let revoked: string[] = [];
let nextUrl = 0;
let root: Root | undefined;
let host: HTMLElement;

function mintObjectUrl(blob: Blob): string {
  const url = `blob:test/${++nextUrl}`;
  blobs.set(url, blob);
  return url;
}

beforeEach(() => {
  blobs.clear();
  revoked = [];
  nextUrl = 0;
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('URL', Object.assign(URL, {
    createObjectURL: vi.fn(mintObjectUrl),
    revokeObjectURL: vi.fn((url: string) => { revoked.push(url); }),
  }));
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const blob = blobs.get(url);
    if (!blob) throw new TypeError('Failed to fetch');
    return { blob: async () => blob } as Response;
  }));
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

function itemOf(resultUrl: string | undefined, extra: Partial<ConversionQueueItem> = {}): ConversionQueueItem {
  return {
    id: 'row-1', file: new File([], 'photo.png'), name: 'photo.png', size: 2048, sourceFormat: 'png', targetFormat: 'pdf',
    status: 'completed', progress: 100, options: {}, resultUrl, resultSize: PDF.length, resultFilename: 'photo.pdf', ...extra,
  };
}

async function render(item: ConversionQueueItem): Promise<void> {
  const noop = () => undefined;
  const props: ComponentProps<typeof QueueItemRow> = { item, onSelectTargetFormat: noop, onOpenOptions: noop, onRemove: noop };
  await act(async () => {
    root!.render(createElement(NextIntlClientProvider, { locale: 'en', messages: testMessages('en'), timeZone: 'UTC' } as never, createElement(QueueItemRow, props)));
  });
}

const link = () => host.querySelector<HTMLAnchorElement>('a[download]')!;

async function blobOf(href: string): Promise<{ type: string; bytes: Uint8Array }> {
  const blob = blobs.get(href)!;
  return { type: blob.type, bytes: new Uint8Array(await blob.arrayBuffer()) };
}

describe('the download link of a finished row', () => {
  it('points an object URL result at an octet-stream blob of the same bytes under the same download name', async () => {
    const typedUrl = mintObjectUrl(new Blob([PDF], { type: 'application/pdf' }));
    await render(itemOf(typedUrl));

    const href = link().getAttribute('href')!;
    expect(href).toMatch(/^blob:/);
    expect(href).not.toBe(typedUrl);
    expect(await blobOf(href)).toEqual({ type: 'application/octet-stream', bytes: PDF });
    expect(link().getAttribute('download')).toBe('photo.pdf');
    // The typed URL is the queue's: still typed and not freed here.
    expect(blobs.get(typedUrl)!.type).toBe('application/pdf');
    expect(revoked).toEqual([]);
  });

  it.each(['/api/storage/file/results%2Fjob-1%2Fphoto.pdf', 'https://files.example.com/photo.pdf'])('leaves the stored result URL %s as it is', async (url) => {
    await render(itemOf(url));
    expect(link().getAttribute('href')).toBe(url);
    expect(link().getAttribute('download')).toBe('photo.pdf');
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it('keeps the result URL as the link while its bytes cannot be read', async () => {
    await render(itemOf('blob:test/gone'));
    expect(link().getAttribute('href')).toBe('blob:test/gone');
  });

  it('frees the octet-stream URL when the row is removed, and never the result URL', async () => {
    const typedUrl = mintObjectUrl(new Blob([PDF], { type: 'application/pdf' }));
    await render(itemOf(typedUrl));
    const href = link().getAttribute('href')!;
    await act(async () => root!.unmount());
    root = undefined;
    expect(revoked).toEqual([href]);
  });

  it('frees the earlier octet-stream URL when the result changes, and links the new one', async () => {
    const first = mintObjectUrl(new Blob([PDF], { type: 'application/pdf' }));
    const second = mintObjectUrl(new Blob([PDF, PDF], { type: 'application/pdf' }));
    await render(itemOf(first));
    const firstHref = link().getAttribute('href')!;
    await render(itemOf(second));
    const secondHref = link().getAttribute('href')!;
    expect(revoked).toEqual([firstHref]);
    expect(secondHref).not.toBe(firstHref);
    expect((await blobOf(secondHref)).bytes).toHaveLength(PDF.length * 2);
  });

  it('does not link a result of a row that is not finished', async () => {
    await render(itemOf(undefined, { status: 'ready', progress: 0 }));
    expect(link()).toBeNull();
  });
});
