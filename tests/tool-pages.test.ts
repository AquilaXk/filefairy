// @vitest-environment jsdom
import { createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toolAccepts } from '../src/hooks/useToolRun';
import { resultNameOf } from '../src/lib/tools/tool-client';
import { defaultToolOptions, TOOLS_WITH_OPTIONS, WEB_TOOLS } from '../src/lib/tools/tool-names';
import { parseToolOptions } from '../src/lib/tools/web-tools';
import { parseConverterSlug } from '../src/lib/slug-parser';
import { drop, mountSlug, paste, stubBrowser, unmountPage } from './helpers/mount-converter-page';

vi.mock('../src/i18n/navigation', () => ({
  Link: ({ href, children, ...rest }: { href: string; children: ReactNode }) => createElement('a', { href, ...rest }, children),
}));
vi.mock('../src/components/Header', () => ({ default: () => null }));
vi.mock('../src/components/Footer', () => ({ default: () => null }));

const { default: ConverterPageView } = await import('../src/components/pages/ConverterPageView');

const MIB = 1024 * 1024;

interface ToolCall {
  url: string;
  body?: unknown;
  signal: AbortSignal | undefined;
  settle: (response: Response) => void;
}

let calls: ToolCall[] = [];
let multipartCalls: string[] = [];
let revoked: string[] = [];
let nextUrl = 0;

/** The page's fetch: the session answers 401, a blob URL answers its bytes, multipart chunking succeeds in parts, and a tool run waits until the test answers it. */
function stubServer(): void {
  calls = [];
  multipartCalls = [];
  revoked = [];
  nextUrl = 0;
  let uploadSeq = 0;
  const sessionAndBlobs = async (url: string, init?: RequestInit) => {
    if (url.startsWith('/api/storage/multipart')) {
      multipartCalls.push(url);
      if (url.includes('action=initiate')) {
        return new Response(JSON.stringify({ uploadId: `up-${++uploadSeq}`, partSize: 16 * MIB }), { status: 200 });
      }
      if (url.includes('action=chunk')) {
        return new Response(JSON.stringify({ etag: `etag-${multipartCalls.length}` }), { status: 200 });
      }
      if (url.includes('action=complete')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { uploadId?: string };
        return new Response(JSON.stringify({ key: `uploads/${body.uploadId ?? 'u'}` }), { status: 200 });
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }
    return url.startsWith('blob:') ? new Response('bytes') : new Response(JSON.stringify({ success: false }), { status: 401 });
  };
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
    if (!String(url).startsWith('/api/tools/')) return sessionAndBlobs(String(url), init);
    return new Promise<Response>((resolve) => calls.push({ url: String(url), body: init?.body, signal: init?.signal ?? undefined, settle: resolve }));
  }));
  URL.createObjectURL = vi.fn(() => `blob:test/${++nextUrl}`);
  URL.revokeObjectURL = vi.fn((url: string) => { revoked.push(url); });
}

beforeEach(() => {
  stubBrowser();
  stubServer();
});
afterEach(unmountPage);


describe('the files a tool page takes', () => {
  it.each([
    ['merge', 'a.PDF', true],
    ['merge', 'a.docx', false],
    ['split', 'book.pdf', true],
    ['rotate', 'photo.png', false],
    ['archive-extract', 'bundle.tar.gz', true],
    ['archive-extract', 'bundle.7z', true],
    ['archive-extract', 'notes.txt', false],
    ['archive-create', 'anything.xyz', true],
    ['resize-image', 'photo.webp', true],
    ['resize-image', 'clip.mp4', false],
    ['crop-image', 'photo.png', true],
    ['remove-exif', 'photo.jpg', true],
    ['remove-exif', 'photo.gif', false],
    ['trim-video', 'clip.mp4', true],
    ['trim-video', 'song.mp3', false],
    ['trim-audio', 'song.flac', true],
    ['trim-audio', 'clip.mp4', false],
    ['extract-audio', 'clip.mkv', true],
    ['extract-audio', 'photo.png', false],
  ] as const)('%s takes %s: %s', (tool, name, accepted) => {
    expect(toolAccepts(tool, name)).toBe(accepted);
  });
});

describe('what a tool run is called and starts with', () => {
  it('names each download as the server names it', () => {
    expect(resultNameOf('merge', 'a.pdf', {})).toBe('merged.pdf');
    expect(resultNameOf('archive-create', 'a.txt', { format: '7z' })).toBe('archive.7z');
    expect(resultNameOf('archive-create', 'a.txt', {})).toBe('archive.zip');
    expect(resultNameOf('split', 'book.pdf', {})).toBe('book-split.zip');
    expect(resultNameOf('rotate', 'book.pdf', {})).toBe('book-rotated.pdf');
  });

  it('starts every tool with options its route accepts', () => {
    expect(defaultToolOptions('archive-create')).toEqual({ format: 'zip' });
    expect(defaultToolOptions('rotate')).toEqual({ rotate: { rotation: 90 } });
    expect(defaultToolOptions('split')).toEqual({});
    expect(defaultToolOptions('create-thumbnail')).toEqual({
      thumbnail: { format: 'png', width: 320, height: 320, fit: 'inside' },
    });
    expect(defaultToolOptions('redact-pdf')).toEqual({ redact: { preset: 'pii', stripMetadata: true } });
    expect(defaultToolOptions('media-package')).toEqual({
      packaging: { format: 'hls', segmentSeconds: 6, segmentType: 'ts' },
    });
    expect(defaultToolOptions('resize-image')).toEqual({ resize: { width: 1280, fit: 'inside' } });
    expect(defaultToolOptions('crop-image')).toEqual({ crop: { width: 512, height: 512 } });
    expect(defaultToolOptions('remove-exif')).toEqual({});
    expect(defaultToolOptions('trim-video')).toEqual({ trim: { start: '00:00:00' } });
    expect(defaultToolOptions('trim-audio')).toEqual({ trim: { start: '00:00:00' } });
    expect(defaultToolOptions('extract-audio')).toEqual({ extractAudio: { format: 'mp3' } });
    expect(defaultToolOptions('page-numbers')).toEqual({
      pageNumbers: {
        position: 'bottom-center',
        format: '{n} / {total}',
        startNumber: 1,
        fontSize: 11,
        margin: 24,
        color: '#333333',
      },
    });
    expect(defaultToolOptions('crop-pdf')).toEqual({ cropPdf: { top: 36, right: 36, bottom: 36, left: 36 } });
    expect(defaultToolOptions('nup-pdf')).toEqual({
      nup: { pagesPerSheet: 2, orientation: 'auto', pageSize: 'a4', margin: 18, border: false },
    });
    expect([...TOOLS_WITH_OPTIONS].sort()).toEqual([
      'archive-create',
      'archive-extract',
      'create-thumbnail',
      'crop-image',
      'crop-pdf',
      'delete-pages',
      'edit-metadata',
      'extract-audio',
      'extract-pages',
      'flatten-pdf',
      'linearize-pdf',
      'media-package',
      'nup-pdf',
      'page-numbers',
      'protect',
      'redact-pdf',
      'reorder-pages',
      'repair-pdf',
      'resize-image',
      'rotate',
      'sign-pdf',
      'split',
      'trim-audio',
      'trim-video',
      'unlock',
      'watermark',
      'watermark-image',
      'watermark-video',
    ]);
  });

  it('has a page for each tool at its own path', () => {
    const paths = [
      'merge-pdf',
      'create-zip-archive',
      'extract-zip-archive',
      'split-pdf',
      'rotate-pdf',
      'protect-pdf',
      'unlock-pdf',
      'watermark-pdf',
      'watermark-image',
      'watermark-video',
      'extract-pdf-pages',
      'delete-pdf-pages',
      'reorder-pdf-pages',
      'sign-pdf',
      'redact-pdf',
      'edit-metadata',
      'create-thumbnail',
      'package-media',
      'resize-image',
      'crop-image',
      'remove-exif',
      'trim-video',
      'trim-audio',
      'extract-audio',
      'add-pdf-page-numbers',
      'repair-pdf',
      'linearize-pdf',
      'flatten-pdf',
      'verify-pdf-signature',
      'crop-pdf',
      'nup-pdf',
    ].map((slug) => parseConverterSlug(slug)?.canonicalPath);
    expect(paths).toEqual([
      '/merge-pdf',
      '/create-zip-archive',
      '/extract-zip-archive',
      '/split-pdf',
      '/rotate-pdf',
      '/protect-pdf',
      '/unlock-pdf',
      '/watermark-pdf',
      '/watermark-image',
      '/watermark-video',
      '/extract-pdf-pages',
      '/delete-pdf-pages',
      '/reorder-pdf-pages',
      '/sign-pdf',
      '/redact-pdf',
      '/edit-metadata',
      '/create-thumbnail',
      '/package-media',
      '/resize-image',
      '/crop-image',
      '/remove-exif',
      '/trim-video',
      '/trim-audio',
      '/extract-audio',
      '/add-pdf-page-numbers',
      '/repair-pdf',
      '/linearize-pdf',
      '/flatten-pdf',
      '/verify-pdf-signature',
      '/crop-pdf',
      '/nup-pdf',
    ]);
    expect(WEB_TOOLS).toHaveLength(paths.length);
  });

  it('keeps non-reference archive-inspect and zip-repair out of web tool slugs', () => {
    expect(parseConverterSlug('inspect-archive')).toBeNull();
    expect(parseConverterSlug('repair-zip')).toBeNull();
  });
});

const pdf = (name: string, bytes = 4) => new File([new Uint8Array(bytes)], name, { type: 'application/pdf' });
/** A file that claims `size` bytes without holding them. */
function claimed(name: string, size: number): File {
  const file = pdf(name);
  Object.defineProperty(file, 'size', { value: size });
  return file;
}

const bar = () => document.querySelector<HTMLElement>('[data-queue-bar]')!;
const summary = () => bar().querySelector('output')!.textContent;
const buttons = () => [...bar().querySelectorAll<HTMLButtonElement>('button')];
const buttonNamed = (name: string) => buttons().find((button) => button.textContent?.trim() === name);
const rows = (host: HTMLElement) => host.querySelectorAll('[aria-label^="Remove "]').length;

async function inQueue(host: HTMLElement, files: File[]) {
  drop(host, files);
  await vi.waitFor(() => expect(document.querySelector('[data-queue-bar]')).not.toBeNull());
}

const pdfAnswer = () => new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'Content-Type': 'application/pdf' } });

describe('a tool that takes one file', () => {
  it('opens a file dialog for one file, and counts the files it leaves out when several are dropped', async () => {
    const host = await mountSlug(ConverterPageView, 'rotate-pdf');
    expect(host.querySelector<HTMLInputElement>('input[type=file]')!.multiple).toBe(false);
    await inQueue(host, [pdf('a.pdf'), pdf('b.pdf'), pdf('c.pdf')]);
    expect(rows(host)).toBe(1);
    expect(summary()).toBe('2 more files were left out because this tool takes one file at a time');
  });

  it('opens a file dialog for several files on a tool that merges them', async () => {
    const host = await mountSlug(ConverterPageView, 'merge-pdf');
    expect(host.querySelector<HTMLInputElement>('input[type=file]')!.multiple).toBe(true);
  });
});

describe('the files a run would be turned away with', () => {
  it('are named before they are sent: more files than a run takes', async () => {
    const host = await mountSlug(ConverterPageView, 'merge-pdf');
    await inQueue(host, Array.from({ length: 51 }, (_, index) => pdf(`f${index}.pdf`)));
    expect(summary()).toBe('A run takes up to 50 files');
    expect(buttonNamed('Merge')!.disabled).toBe(true);
  });

  it('dispatches files together over 64 MiB as an async multipart tool job', async () => {
    const host = await mountSlug(ConverterPageView, 'merge-pdf');
    await inQueue(host, [claimed('a.pdf', 40 * MIB), claimed('b.pdf', 40 * MIB)]);
    expect(buttonNamed('Merge')!.disabled).toBe(false);
    buttonNamed('Merge')!.click();
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(multipartCalls.filter((u) => u.includes('action=initiate'))).toHaveLength(2);
    expect(multipartCalls.filter((u) => u.includes('action=chunk'))).toHaveLength(6);
    expect(multipartCalls.filter((u) => u.includes('action=complete'))).toHaveLength(2);
    expect(calls[0].url).toBe('/api/tools/jobs');
    expect(JSON.parse(String(calls[0].body))).toMatchObject({
      tool: 'merge',
      files: [
        { key: 'uploads/up-1', name: 'a.pdf' },
        { key: 'uploads/up-2', name: 'b.pdf' },
      ],
    });
  });

  it('are named before they are sent: a file with nothing in it', async () => {
    const host = await mountSlug(ConverterPageView, 'merge-pdf');
    await inQueue(host, [pdf('a.pdf'), pdf('empty.pdf', 0)]);
    expect(summary()).toBe('Some files are empty');
    expect(buttonNamed('Merge')!.disabled).toBe(true);
    expect(calls).toEqual([]);
  });

  it('let a run through when the files are in order', async () => {
    const host = await mountSlug(ConverterPageView, 'merge-pdf');
    await inQueue(host, [pdf('a.pdf'), pdf('b.pdf')]);
    expect(buttonNamed('Merge')!.disabled).toBe(false);
  });
});

describe('a run in flight', () => {
  async function startMerge(host: HTMLElement) {
    await inQueue(host, [pdf('a.pdf'), pdf('b.pdf')]);
    buttonNamed('Merge')!.click();
    await vi.waitFor(() => expect(calls).toHaveLength(1));
  }

  it('can be cancelled, and leaves the files ready to run again', async () => {
    const host = await mountSlug(ConverterPageView, 'merge-pdf');
    await startMerge(host);
    expect(summary()).toBe('Working on it');
    buttonNamed('Cancel')!.click();
    await vi.waitFor(() => expect(buttonNamed('Merge')).toBeDefined());
    expect(calls[0].signal?.aborted).toBe(true);
    expect(rows(host)).toBe(2);
    calls[0].settle(pdfAnswer());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(summary()).toBe('2 files are ready');
    expect(document.querySelector('a[download]')).toBeNull();
  });

  it('is stopped by a file pasted over it, and its answer no longer replaces the page', async () => {
    const host = await mountSlug(ConverterPageView, 'merge-pdf');
    await startMerge(host);
    paste([pdf('c.pdf')]);
    await vi.waitFor(() => expect(rows(host)).toBe(3));
    expect(calls[0].signal?.aborted).toBe(true);
    calls[0].settle(pdfAnswer());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(summary()).toBe('3 files are ready');
    expect(document.querySelector('a[download]')).toBeNull();
    expect(revoked).toHaveLength(1);
  });

  it('keeps keyboard focus on the one button that runs, cancels and starts over', async () => {
    const host = await mountSlug(ConverterPageView, 'merge-pdf');
    await inQueue(host, [pdf('a.pdf'), pdf('b.pdf')]);
    const primary = buttonNamed('Merge')!;
    primary.focus();
    primary.click();
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    // A focused button that is disabled loses focus in the browsers that apply the focus fixup rule.
    expect(primary.disabled).toBe(false);
    expect(document.activeElement).toBe(primary);
    calls[0].settle(pdfAnswer());
    await vi.waitFor(() => expect(summary()).toBe('Done'));
    expect(document.activeElement).toBe(primary);
    expect(primary.textContent?.trim()).toBe('Start over');
  });
});

describe('a finished run', () => {
  it('can be run again with other options, without uploading the file again', async () => {
    const host = await mountSlug(ConverterPageView, 'rotate-pdf');
    await inQueue(host, [pdf('book.pdf')]);
    buttonNamed('Rotate')!.click();
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    calls[0].settle(pdfAnswer());
    await vi.waitFor(() => expect(summary()).toBe('Done'));

    const optionsButton = buttons().find((button) => button.textContent?.trim() === 'Options')!;
    expect(optionsButton.disabled).toBe(false);
    optionsButton.click();
    const turn = await vi.waitFor(() => {
      const radio = document.querySelector<HTMLInputElement>('input[name=tool-rotation][type=radio]:not(:checked)');
      expect(radio).not.toBeNull();
      return radio!;
    });
    turn.click();
    [...document.querySelectorAll<HTMLButtonElement>('dialog button')].find((button) => button.textContent?.trim() === 'Apply Options')!.click();

    await vi.waitFor(() => expect(buttonNamed('Rotate')?.disabled).toBe(false));
    expect(rows(host)).toBe(1);
    expect(document.querySelector('a[download]')).toBeNull();
  });

  it('links the result as an octet-stream blob, so iOS saves the PDF instead of showing it', async () => {
    const host = await mountSlug(ConverterPageView, 'rotate-pdf');
    await inQueue(host, [pdf('book.pdf')]);
    buttonNamed('Rotate')!.click();
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    calls[0].settle(pdfAnswer());
    await vi.waitFor(() => expect(summary()).toBe('Done'));

    const made = vi.mocked(URL.createObjectURL).mock;
    const typedUrl = made.results[0].value as string;
    expect((made.calls[0][0] as Blob).type).toBe('application/pdf');
    await vi.waitFor(() => expect(document.querySelector('a[download]')?.getAttribute('href')).not.toBe(typedUrl));
    const link = document.querySelector<HTMLAnchorElement>('a[download]')!;
    expect(link.getAttribute('download')).toBe('book-rotated.pdf');
    expect(link.getAttribute('href')).toBe(made.results.at(-1)!.value);
    expect((made.calls.at(-1)![0] as Blob).type).toBe('application/octet-stream');
  });

  it('keeps its result when the options are applied unchanged', async () => {
    const host = await mountSlug(ConverterPageView, 'rotate-pdf');
    await inQueue(host, [pdf('book.pdf')]);
    buttonNamed('Rotate')!.click();
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    calls[0].settle(pdfAnswer());
    await vi.waitFor(() => expect(summary()).toBe('Done'));
    buttons().find((button) => button.textContent?.trim() === 'Options')!.click();
    await vi.waitFor(() => expect(document.querySelector('dialog')).not.toBeNull());
    [...document.querySelectorAll<HTMLButtonElement>('dialog button')].find((button) => button.textContent?.trim() === 'Apply Options')!.click();
    await vi.waitFor(() => expect(document.querySelector('dialog[open]')).toBeNull());
    expect(summary()).toBe('Done');
    expect(document.querySelector('a[download]')).not.toBeNull();
  });
});

describe('a split by ranges with no range', () => {
  it('says what is missing instead of leaving a disabled button unexplained', async () => {
    const host = await mountSlug(ConverterPageView, 'split-pdf');
    await inQueue(host, [pdf('book.pdf')]);
    buttons().find((button) => button.textContent?.trim() === 'Options')!.click();
    const byRanges = await vi.waitFor(() => {
      const radio = document.querySelector<HTMLInputElement>('input[name=tool-split-mode]:not(:checked)');
      expect(radio).not.toBeNull();
      return radio!;
    });
    byRanges.click();
    await vi.waitFor(() => expect(document.querySelector('#tool-split-ranges')).not.toBeNull());
    [...document.querySelectorAll<HTMLButtonElement>('dialog button')].find((button) => button.textContent?.trim() === 'Apply Options')!.click();
    await vi.waitFor(() => expect(summary()).toBe('Enter the page ranges to split by'));
    expect(buttonNamed('Split')!.disabled).toBe(true);
  });

  it.each([
    ['protect-pdf', 'Protect', 'Enter a password in Options'],
    ['unlock-pdf', 'Unlock', 'Enter the PDF password in Options'],
    ['watermark-pdf', 'Watermark', 'Enter watermark text in Options'],
    ['extract-pdf-pages', 'Extract pages', 'Enter the page range in Options'],
    ['delete-pdf-pages', 'Delete pages', 'Enter the page range in Options'],
  ] as const)('guides the visitor on %s until the required option is entered', async (slug, actionName, expectedStatus) => {
    const host = await mountSlug(ConverterPageView, slug);
    await inQueue(host, [pdf('book.pdf')]);
    await vi.waitFor(() => expect(summary()).toBe(expectedStatus));
    expect(buttonNamed(actionName)!.disabled).toBe(true);
  });

  it('aligns protect-pdf granular permissions defaults with backend and submits print, modify, extract, annotate, and source PDF access', async () => {
    const host = await mountSlug(ConverterPageView, 'protect-pdf');
    await inQueue(host, [pdf('secret.pdf')]);
    buttons().find((button) => button.textContent?.trim() === 'Options')!.click();
    const printSelect = await vi.waitFor(() => {
      const el = document.querySelector<HTMLSelectElement>('#tool-protect-perm-print');
      expect(el).not.toBeNull();
      return el!;
    });
    const modifySelect = document.querySelector<HTMLSelectElement>('#tool-protect-perm-modify')!;
    const extractBox = document.querySelector<HTMLInputElement>('#tool-protect-perm-extract')!;
    const annotateBox = document.querySelector<HTMLInputElement>('#tool-protect-perm-annotate')!;
    // print defaults to full; modify defaults to none; extract and annotate default to unchecked.
    expect(printSelect.value).toBe('full');
    expect(modifySelect.value).toBe('none');
    expect(extractBox.checked).toBe(false);
    expect(annotateBox.checked).toBe(false);

    const setField = (el: HTMLInputElement | HTMLSelectElement, value: string, eventType: 'input' | 'change') => {
      const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
      el.dispatchEvent(new Event(eventType, { bubbles: true }));
    };

    const userPass = document.querySelector<HTMLInputElement>('#tool-protect-user')!;
    setField(userPass, 'pw123', 'input');
    setField(printSelect, 'low', 'change');
    setField(modifySelect, 'form', 'change');
    extractBox.click();
    annotateBox.click();
    setField(document.querySelector<HTMLInputElement>('#tool-pdf-password')!, 'old-secret', 'input');
    document.querySelector<HTMLInputElement>('#tool-pdf-confirm-rights')!.click();
    [...document.querySelectorAll<HTMLButtonElement>('dialog button')].find((b) => b.textContent?.trim() === 'Apply Options')!.click();

    await vi.waitFor(() => expect(buttonNamed('Protect')!.disabled).toBe(false));
    buttonNamed('Protect')!.click();
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    const form = calls[0].body as FormData;
    const rawOptions = String(form.get('options'));
    const parsed = parseToolOptions('protect', rawOptions);
    expect(parsed.protect?.permissions).toEqual({
      print: 'low',
      modify: 'form',
      extract: true,
      annotate: true,
    });
    expect(parsed.password).toBe('old-secret');
    expect(parsed.confirmEditRights).toBe(true);
  });

  it('enables unlock-pdf when confirmEditRights is checked without a user password', async () => {
    const host = await mountSlug(ConverterPageView, 'unlock-pdf');
    await inQueue(host, [pdf('restricted.pdf')]);
    expect(buttonNamed('Unlock')!.disabled).toBe(true);

    buttons().find((button) => button.textContent?.trim() === 'Options')!.click();
    const confirmBox = await vi.waitFor(() => {
      const box = document.querySelector<HTMLInputElement>('dialog input[type=checkbox]');
      expect(box).not.toBeNull();
      return box!;
    });
    confirmBox.click();
    [...document.querySelectorAll<HTMLButtonElement>('dialog button')].find((b) => b.textContent?.trim() === 'Apply Options')!.click();

    await vi.waitFor(() => expect(buttonNamed('Unlock')!.disabled).toBe(false));
    expect(summary()).toBe('1 file is ready');
    buttonNamed('Unlock')!.click();
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    const form = calls[0].body as FormData;
    const sent = JSON.parse(String(form.get('options'))) as { confirmEditRights?: boolean; unlock?: { password?: string; confirmEditRights?: boolean } };
    expect(sent.confirmEditRights).toBe(true);
    expect(sent.unlock?.confirmEditRights).toBe(true);
    expect(sent.unlock?.password).toBeUndefined();
  });

  it('keeps watermark opacity and rotation undefined instead of 0 when cleared', async () => {
    const host = await mountSlug(ConverterPageView, 'watermark-pdf');
    await inQueue(host, [pdf('doc.pdf')]);
    buttons().find((button) => button.textContent?.trim() === 'Options')!.click();
    const textInput = await vi.waitFor(() => {
      const input = document.querySelector<HTMLInputElement>('#tool-wm-text');
      expect(input).not.toBeNull();
      return input!;
    });
    const setInputValue = (el: HTMLInputElement, value: string) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const opacityInput = document.querySelector<HTMLInputElement>('#tool-wm-opacity')!;
    const rotationInput = document.querySelector<HTMLInputElement>('#tool-wm-rotation')!;

    setInputValue(textInput, 'CONFIDENTIAL');
    setInputValue(opacityInput, '0.5');
    setInputValue(opacityInput, '');
    setInputValue(rotationInput, '30');
    setInputValue(rotationInput, '');

    [...document.querySelectorAll<HTMLButtonElement>('dialog button')].find((b) => b.textContent?.trim() === 'Apply Options')!.click();
    await vi.waitFor(() => expect(buttonNamed('Watermark')!.disabled).toBe(false));
    buttonNamed('Watermark')!.click();
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    const form = calls[0].body as FormData;
    const sent = JSON.parse(String(form.get('options'))) as { watermark?: { opacity?: number; rotation?: number; text?: string } };
    expect(sent.watermark?.text).toBe('CONFIDENTIAL');
    expect(sent.watermark?.opacity).toBeUndefined();
    expect(sent.watermark?.rotation).toBeUndefined();
  });
});

describe('the archive format', () => {
  it('offers every format the server creates, TAR among them', async () => {
    const host = await mountSlug(ConverterPageView, 'create-zip-archive');
    await inQueue(host, [new File(['x'], 'notes.txt')]);
    buttons().find((button) => button.textContent?.trim() === 'Options')!.click();
    const select = await vi.waitFor(() => {
      const element = document.querySelector<HTMLSelectElement>('#tool-archive-format');
      expect(element).not.toBeNull();
      return element!;
    });
    const { WEB_TOOL_ARCHIVE_CREATE_FORMATS } = await import('../src/lib/tools/web-tool-pdf-archive-ops');
    expect([...select.options].map((option) => option.value).sort()).toEqual([...WEB_TOOL_ARCHIVE_CREATE_FORMATS].sort());
  });
});

describe('download all of an unpacked archive', () => {
  const entries = {
    entries: [
      { name: 'a.txt', size: 1, mimeType: 'text/plain', data: btoa('a') },
      { name: 'b.txt', size: 1, mimeType: 'text/plain', data: btoa('b') },
    ],
  };

  async function unpacked() {
    const host = await mountSlug(ConverterPageView, 'extract-zip-archive');
    await inQueue(host, [new File(['x'], 'bundle.zip')]);
    buttonNamed('Extract')!.click();
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    calls[0].settle(Response.json(entries));
    await vi.waitFor(() => expect(buttons().find((button) => button.textContent?.includes('Download all'))).toBeDefined());
    return buttons().find((button) => button.textContent?.includes('Download all'))!;
  }

  it('clicks a link attached to the page and keeps the URL until the browser has read it', async () => {
    const attached: boolean[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function click(this: HTMLAnchorElement) {
      attached.push(this.isConnected && this.download === 'files.zip');
    });
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const button = await unpacked();
    revoked.length = 0;
    button.click();
    await vi.waitFor(() => expect(attached).toEqual([true]));
    const bundle = (URL.createObjectURL as ReturnType<typeof vi.fn>).mock.results.at(-1)!.value as string;
    expect(revoked).not.toContain(bundle);
    vi.advanceTimersByTime(60_000);
    expect(revoked).toContain(bundle);
    vi.useRealTimers();
  });

  it('says so when the files cannot be bundled', async () => {
    const button = await unpacked();
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    button.click();
    await vi.waitFor(() => expect(bar().querySelector('[role=alert]')?.textContent).toBe('Could not build the ZIP archive.'));
  });

  it('prepares a single-use bundle ticket for server-keyed unpacked entries without buffering res.blob() or falling back per file', async () => {
    const serverEntries = {
      entries: [
        { name: 'a.txt', size: 1, mimeType: 'text/plain', key: 'k/a.txt', url: '/api/storage/file/k%2Fa.txt' },
        { name: 'b.txt', size: 1, mimeType: 'text/plain', key: 'k/b.txt', url: '/api/storage/file/k%2Fb.txt' },
      ],
    };
    const host = await mountSlug(ConverterPageView, 'extract-zip-archive');
    await inQueue(host, [new File(['x'], 'bundle.zip')]);
    buttonNamed('Extract')!.click();
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    calls[0].settle(Response.json(serverEntries));
    await vi.waitFor(() => expect(buttons().find((button) => button.textContent?.includes('Download all'))).toBeDefined());
    const button = buttons().find((btn) => btn.textContent?.includes('Download all'))!;

    const clicked: Array<{ href: string; download: string }> = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function click(this: HTMLAnchorElement) {
      clicked.push({ href: this.getAttribute('href') ?? '', download: this.download });
    });

    const requestedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        requestedUrls.push(String(url));
        const res = new Response(JSON.stringify({ success: true, downloadUrl: '/api/storage/bundle?ticket=tok123' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
        vi.spyOn(res, 'blob').mockImplementation(() => {
          throw new Error('res.blob() must not be called for server-keyed tool bundles');
        });
        return res;
      })
    );

    button.click();
    await vi.waitFor(() => expect(clicked).toEqual([{ href: '/api/storage/bundle?ticket=tok123', download: 'files.zip' }]));
    expect(requestedUrls).toEqual(['/api/storage/bundle?prepare=1']);

    // Failure on prepare=1 reports error without falling back to individual file fetches
    requestedUrls.length = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        requestedUrls.push(String(url));
        return new Response(JSON.stringify({ success: false, error: 'expired' }), { status: 410 });
      })
    );
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    button.click();
    await vi.waitFor(() => expect(bar().querySelector('[role=alert]')?.textContent).toBe('Could not build the ZIP archive.'));
    expect(requestedUrls).toEqual(['/api/storage/bundle?prepare=1']);
  });

  it('streams local unpacked entries via res.body without calling res.blob()', async () => {
    const button = await unpacked();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        const res = new Response('entry-stream-content');
        vi.spyOn(res, 'blob').mockImplementation(() => {
          throw new Error('res.blob() must not be called when res.body is available');
        });
        return res;
      })
    );
    const clicked: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function click(this: HTMLAnchorElement) {
      clicked.push(this.download);
    });
    button.click();
    await vi.waitFor(() => expect(clicked).toEqual(['files.zip']));
  });
});

describe('operation-scoped conversion OptionsModal', () => {
  const rowOptionsButton = () =>
    [...document.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.trim() === 'Options')!;

  it('keeps ordinary jpg-to-pdf OptionsModal free of PDF/A, PDF optimization, watermark, and encryption controls', async () => {
    const host = await mountSlug(ConverterPageView, 'jpg-to-pdf');
    await inQueue(host, [new File(['jpeg-bytes'], 'photo.jpg', { type: 'image/jpeg' })]);
    await vi.waitFor(() => expect(rowOptionsButton()).toBeDefined());
    rowOptionsButton().click();
    await vi.waitFor(() => expect(document.querySelector('dialog')).not.toBeNull());
    expect(document.querySelector('#opt-doc-orientation')).not.toBeNull();
    expect(document.querySelector('#opt-pdf-pdfa')).toBeNull();
    expect(document.querySelector('#opt-pdf-optimize')).toBeNull();
    expect(document.querySelector('dialog input[type=password]')).toBeNull();
  });

  it('exposes PDF/A conformance on pdfa-converter (defaulting to PDF/A-2b) and PDF optimization on compress-pdf only', async () => {
    const pdfaHost = await mountSlug(ConverterPageView, 'pdfa-converter');
    await inQueue(pdfaHost, [pdf('archive.pdf')]);
    await vi.waitFor(() => expect(rowOptionsButton()).toBeDefined());
    rowOptionsButton().click();
    const pdfaSelect = await vi.waitFor(() => {
      const el = document.querySelector<HTMLSelectElement>('#opt-pdf-pdfa');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(pdfaSelect.value).toBe('pdfa-2b');
    expect(document.querySelector('#opt-pdf-optimize')).toBeNull();
  });

  it('exposes PDF optimization profiles on compress-pdf without PDF/A conformance', async () => {
    const compressHost = await mountSlug(ConverterPageView, 'compress-pdf');
    await inQueue(compressHost, [pdf('scan.pdf')]);
    await vi.waitFor(() => expect(rowOptionsButton()).toBeDefined());
    rowOptionsButton().click();
    await vi.waitFor(() => expect(document.querySelector('#opt-pdf-optimize')).not.toBeNull());
    expect(document.querySelector('#opt-pdf-pdfa')).toBeNull();
  });
});

describe('Batch 5 UI-vs-API option parity and P0 fixes', () => {
  const setInput = (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const setSelect = (el: HTMLSelectElement, value: string) => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const applyModal = () => {
    [...document.querySelectorAll<HTMLButtonElement>('dialog button')]
      .find((b) => b.textContent?.trim() === 'Apply Options')!
      .click();
  };

  it('omits the Options button on /remove-exif so no empty modal can open', async () => {
    const host = await mountSlug(ConverterPageView, 'remove-exif');
    await inQueue(host, [new File([new Uint8Array([0xff, 0xd8])], 'photo.jpg', { type: 'image/jpeg' })]);
    expect(buttonNamed('Options')).toBeUndefined();
    expect(buttonNamed('Remove EXIF')!.disabled).toBe(false);
  });

  it('clamps /package-media segmentSeconds to API bounds (2..10)', async () => {
    const host = await mountSlug(ConverterPageView, 'package-media');
    await inQueue(host, [new File([new Uint8Array(16)], 'clip.mp4', { type: 'video/mp4' })]);
    buttonNamed('Options')!.click();
    const segInput = await vi.waitFor(() => {
      const el = document.querySelector<HTMLInputElement>('#tool-pkg-seconds');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(segInput.min).toBe('2');
    expect(segInput.max).toBe('10');

    setInput(segInput, '60');
    applyModal();
    await vi.waitFor(() => expect(document.querySelector('dialog[open]')).toBeNull());

    buttonNamed('Package media')!.click();
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    const parsed = parseToolOptions('media-package', String((calls[0].body as FormData).get('options')));
    expect(parsed.packaging?.segmentSeconds).toBe(10);
  });

  it('exposes anchor position and mutually exclusive left/top coordinates on /crop-image', async () => {
    const host = await mountSlug(ConverterPageView, 'crop-image');
    await inQueue(host, [new File([new Uint8Array(16)], 'photo.png', { type: 'image/png' })]);
    buttonNamed('Options')!.click();
    const posSelect = await vi.waitFor(() => {
      const el = document.querySelector<HTMLSelectElement>('#tool-crop-position');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(posSelect.options.length).toBe(11);
    setSelect(posSelect, 'attention');
    applyModal();
    await vi.waitFor(() => expect(document.querySelector('dialog[open]')).toBeNull());

    buttonNamed('Crop image')!.click();
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    const anchorParsed = parseToolOptions('crop-image', String((calls[0].body as FormData).get('options')));
    expect(anchorParsed.crop).toEqual({ width: 512, height: 512, position: 'attention' });

    // Re-open and switch to explicit coordinates mode.
    calls[0].settle(new Response(new Uint8Array([1, 2, 3]), { status: 200 }));
    await vi.waitFor(() => expect(summary()).toBe('Done'));
    buttonNamed('Options')!.click();
    const coordsRadio = await vi.waitFor(() => {
      const radios = [...document.querySelectorAll<HTMLInputElement>('input[name="tool-crop-mode"]')];
      expect(radios).toHaveLength(2);
      return radios[1];
    });
    coordsRadio.click();
    const leftInput = await vi.waitFor(() => {
      const el = document.querySelector<HTMLInputElement>('#tool-crop-left');
      expect(el).not.toBeNull();
      return el!;
    });
    const topInput = document.querySelector<HTMLInputElement>('#tool-crop-top')!;
    setInput(leftInput, '40');
    setInput(topInput, '25');
    applyModal();
    await vi.waitFor(() => expect(document.querySelector('dialog[open]')).toBeNull());

    buttonNamed('Crop image')!.click();
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    const coordsParsed = parseToolOptions('crop-image', String((calls[1].body as FormData).get('options')));
    expect(coordsParsed.crop).toEqual({ width: 512, height: 512, left: 40, top: 25 });
  });

  it('exposes all 10 positions, fontSize, fontColor, layer, and PDF password on /watermark-pdf', async () => {
    const host = await mountSlug(ConverterPageView, 'watermark-pdf');
    await inQueue(host, [pdf('doc.pdf')]);
    buttonNamed('Options')!.click();
    const posSelect = await vi.waitFor(() => {
      const el = document.querySelector<HTMLSelectElement>('#tool-wm-position');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(posSelect.options.length).toBe(10);
    setInput(document.querySelector<HTMLInputElement>('#tool-wm-text')!, 'DRAFT');
    setInput(document.querySelector<HTMLInputElement>('#tool-wm-font-size')!, '48');
    setInput(document.querySelector<HTMLInputElement>('#tool-wm-font-color')!, '#1e40af');
    setSelect(posSelect, 'bottom-left');
    setSelect(document.querySelector<HTMLSelectElement>('#tool-wm-layer')!, 'under');
    setInput(document.querySelector<HTMLInputElement>('#tool-pdf-password')!, 'open-pw');
    applyModal();

    await vi.waitFor(() => expect(buttonNamed('Watermark')!.disabled).toBe(false));
    buttonNamed('Watermark')!.click();
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    const parsed = parseToolOptions('watermark', String((calls[0].body as FormData).get('options')));
    expect(parsed.watermark).toMatchObject({
      text: 'DRAFT',
      fontSize: 48,
      fontColor: '#1e40af',
      position: 'bottom-left',
      layer: 'under',
    });
    expect(parsed.password).toBe('open-pw');
  });

  it('exposes subFilter, name, contactInfo, visible stamp, and PDF password on /sign-pdf', async () => {
    const host = await mountSlug(ConverterPageView, 'sign-pdf');
    await inQueue(host, [pdf('contract.pdf')]);
    buttonNamed('Options')!.click();
    const pemRadio = await vi.waitFor(() => {
      const radios = [...document.querySelectorAll<HTMLInputElement>('input[name="sign-cred-mode"]')];
      expect(radios).toHaveLength(2);
      return radios[1];
    });
    pemRadio.click();
    const certInput = await vi.waitFor(() => {
      const el = document.querySelector<HTMLTextAreaElement>('#tool-sign-cert');
      expect(el).not.toBeNull();
      return el!;
    });
    setInput(certInput, '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----');
    setInput(document.querySelector<HTMLTextAreaElement>('#tool-sign-key')!, '-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----');
    setSelect(document.querySelector<HTMLSelectElement>('#tool-sign-subfilter')!, 'ETSI.CAdES.detached');
    setInput(document.querySelector<HTMLInputElement>('#tool-sign-name')!, 'Jane Doe');
    setInput(document.querySelector<HTMLInputElement>('#tool-sign-contact')!, 'jane@example.com');
    document.querySelector<HTMLInputElement>('#tool-sign-visible-enabled')!.click();
    const visibleText = await vi.waitFor(() => {
      const el = document.querySelector<HTMLInputElement>('#tool-sign-visible-text');
      expect(el).not.toBeNull();
      return el!;
    });
    setInput(visibleText, 'Approved');
    setInput(document.querySelector<HTMLInputElement>('#tool-sign-visible-page')!, '2');
    setInput(document.querySelector<HTMLInputElement>('#tool-pdf-password')!, 'doc-pw');
    applyModal();

    await vi.waitFor(() => expect(buttonNamed('Sign PDF')!.disabled).toBe(false));
    buttonNamed('Sign PDF')!.click();
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    const parsed = parseToolOptions('sign-pdf', String((calls[0].body as FormData).get('options')));
    expect(parsed.sign).toMatchObject({
      subFilter: 'ETSI.CAdES.detached',
      name: 'Jane Doe',
      contactInfo: 'jane@example.com',
      visible: { page: 2, x: 36, y: 36, width: 220, height: 64, text: 'Approved' },
    });
    expect(parsed.password).toBe('doc-pw');
  });

  it('exposes color, mode, dpi, structured regions, and PDF password on /redact-pdf', async () => {
    const host = await mountSlug(ConverterPageView, 'redact-pdf');
    await inQueue(host, [pdf('private.pdf')]);
    buttonNamed('Options')!.click();
    const modeSelect = await vi.waitFor(() => {
      const el = document.querySelector<HTMLSelectElement>('#tool-redact-mode');
      expect(el).not.toBeNull();
      return el!;
    });
    setSelect(document.querySelector<HTMLSelectElement>('#tool-redact-preset')!, '');
    setSelect(modeSelect, 'rasterize');
    setInput(document.querySelector<HTMLInputElement>('#tool-redact-dpi')!, '240');
    setInput(document.querySelector<HTMLInputElement>('#tool-redact-color')!, '#111827');
    [...document.querySelectorAll<HTMLButtonElement>('dialog button')].find((b) => b.textContent?.includes('Add region'))!.click();
    const regionPage = await vi.waitFor(() => {
      const el = document.querySelector<HTMLInputElement>('#tool-redact-region-0-page');
      expect(el).not.toBeNull();
      return el!;
    });
    setInput(regionPage, '2');
    setInput(document.querySelector<HTMLInputElement>('#tool-redact-region-0-x')!, '100');
    setInput(document.querySelector<HTMLInputElement>('#tool-pdf-password')!, 'redact-pw');
    applyModal();

    await vi.waitFor(() => expect(buttonNamed('Redact PDF')!.disabled).toBe(false));
    buttonNamed('Redact PDF')!.click();
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    const parsed = parseToolOptions('redact-pdf', String((calls[0].body as FormData).get('options')));
    expect(parsed.redact).toMatchObject({
      mode: 'rasterize',
      dpi: 240,
      color: '#111827',
      regions: [{ page: 2, x: 100, y: 72, width: 180, height: 24 }],
    });
    expect(parsed.password).toBe('redact-pw');
  });

  it('exposes Creator/Producer and explicit null field removal on /edit-metadata', async () => {
    const host = await mountSlug(ConverterPageView, 'edit-metadata');
    await inQueue(host, [pdf('report.pdf')]);
    buttonNamed('Options')!.click();
    const creatorInput = await vi.waitFor(() => {
      const el = document.querySelector<HTMLInputElement>('#tool-meta-creator');
      expect(el).not.toBeNull();
      return el!;
    });
    setInput(creatorInput, 'FileFairy Studio');
    setInput(document.querySelector<HTMLInputElement>('#tool-meta-producer')!, 'PDF Writer');
    document.querySelector<HTMLInputElement>('#tool-meta-clear-author')!.click();
    expect(document.querySelector<HTMLInputElement>('#tool-meta-author')!.disabled).toBe(true);
    setInput(document.querySelector<HTMLInputElement>('#tool-pdf-password')!, 'meta-pw');
    applyModal();

    await vi.waitFor(() => expect(buttonNamed('Save metadata')!.disabled).toBe(false));
    buttonNamed('Save metadata')!.click();
    await vi.waitFor(() => expect(calls.some((c) => c.url === '/api/tools/edit-metadata')).toBe(true));
    const submitCall = calls.find((c) => c.url === '/api/tools/edit-metadata')!;
    const parsed = parseToolOptions('edit-metadata', String((submitCall.body as FormData).get('options')));
    expect(parsed.metadata?.set).toEqual({
      Creator: 'FileFairy Studio',
      Producer: 'PDF Writer',
      Author: null,
    });
    expect(parsed.password).toBe('meta-pw');
  });

  it.each([
    ['split-pdf', 'split', 'Split'],
    ['rotate-pdf', 'rotate', 'Rotate'],
    ['extract-pdf-pages', 'extract-pages', 'Extract pages'],
    ['delete-pdf-pages', 'delete-pages', 'Delete pages'],
    ['reorder-pdf-pages', 'reorder-pages', 'Reorder pages'],
  ] as const)('exposes encrypted PDF password access on /%s', async (slug, tool, actionName) => {
    const host = await mountSlug(ConverterPageView, slug);
    await inQueue(host, [pdf('locked.pdf')]);
    buttonNamed('Options')!.click();
    const pwInput = await vi.waitFor(() => {
      const el = document.querySelector<HTMLInputElement>('#tool-pdf-password');
      expect(el).not.toBeNull();
      return el!;
    });
    if (tool === 'extract-pages' || tool === 'delete-pages') {
      setInput(document.querySelector<HTMLInputElement>('#tool-pages-input')!, '1');
    } else if (tool === 'reorder-pages') {
      setInput(document.querySelector<HTMLInputElement>('#tool-reorder-input')!, '1');
    }
    setInput(pwInput, 'locked-123');
    document.querySelector<HTMLInputElement>('#tool-pdf-confirm-rights')!.click();
    applyModal();

    await vi.waitFor(() => expect(buttonNamed(actionName)!.disabled).toBe(false));
    buttonNamed(actionName)!.click();
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    const parsed = parseToolOptions(tool, String((calls[0].body as FormData).get('options')));
    expect(parsed.password).toBe('locked-123');
    expect(parsed.confirmEditRights).toBe(true);
  });

  it('switches crop-pdf between margins and explicit box modes without sending conflicting keys', async () => {
    const host = await mountSlug(ConverterPageView, 'crop-pdf');
    await inQueue(host, [pdf('sheet.pdf')]);
    buttonNamed('Options')!.click();
    const radios = await vi.waitFor(() => {
      const found = [...document.querySelectorAll<HTMLInputElement>('input[name="tool-crop-pdf-mode"]')];
      expect(found).toHaveLength(2);
      return found;
    });
    radios[1].click();
    const widthInput = await vi.waitFor(() => {
      const el = document.querySelector<HTMLInputElement>('#tool-crop-pdf-width');
      expect(el).not.toBeNull();
      return el!;
    });
    setInput(widthInput, '400');
    applyModal();
    await vi.waitFor(() => expect(document.querySelector('dialog[open]')).toBeNull());

    buttonNamed('Crop PDF')!.click();
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    const parsed = parseToolOptions('crop-pdf', String((calls[0].body as FormData).get('options')));
    expect(parsed.cropPdf).toMatchObject({ x: 0, y: 0, width: 400, height: 842 });
    expect(parsed.cropPdf?.top).toBeUndefined();
    expect(parsed.cropPdf?.left).toBeUndefined();
  });

  it('renders structured signature verification states for verify-pdf-signature without claiming CA trust', async () => {
    const host = await mountSlug(ConverterPageView, 'verify-pdf-signature');
    await inQueue(host, [pdf('signed.pdf')]);
    expect(buttonNamed('Options')).toBeUndefined();
    buttonNamed('Verify signatures')!.click();
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    calls[0].settle(
      Response.json({
        valid: true,
        signatureCount: 1,
        signatures: [
          {
            byteRangeValid: true,
            integrityValid: true,
            signer: 'CN=Alice Example',
            issuer: null,
            validFrom: '2026-01-01T00:00:00Z',
            validTo: '2028-01-01T00:00:00Z',
            subFilter: 'adbe.pkcs7.detached',
            coversWholeDocument: true,
            reason: null,
          },
        ],
      })
    );
    await vi.waitFor(() => expect(host.textContent).toContain('Signature cryptographic integrity verified'));
    expect(host.textContent).toContain('CN=Alice Example');
    expect(host.textContent).toContain('Certificate authority trust is not evaluated');
    expect(host.textContent).toContain('Not available');
  });
});
