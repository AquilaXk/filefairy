'use client';

import React, { useEffect, useId, useRef, useState, type RefObject } from 'react';
import { Download, Loader2, X } from 'lucide-react';
import { useTranslations } from '#intl';
import { useDownloadHref } from '@/hooks/useDownloadHref';
import { useModalDialog } from '@/hooks/useModalDialog';

export type PreviewMediaKind = 'image' | 'audio' | 'video' | 'pdf' | 'text';

/** Strict allowlist of formats safe to preview inline; HTML and SVG are excluded. */
export const SAFE_PREVIEW_ALLOWLIST: ReadonlyMap<string, PreviewMediaKind> = new Map<string, PreviewMediaKind>([
  ['png', 'image'],
  ['jpg', 'image'],
  ['jpeg', 'image'],
  ['webp', 'image'],
  ['gif', 'image'],
  ['bmp', 'image'],
  ['avif', 'image'],
  ['pdf', 'pdf'],
  ['mp4', 'video'],
  ['webm', 'video'],
  ['mp3', 'audio'],
  ['wav', 'audio'],
  ['ogg', 'audio'],
  ['txt', 'text'],
  ['md', 'text'],
  ['json', 'text'],
  ['csv', 'text'],
  ['xml', 'text'],
]);

export const MAX_PREVIEW_TEXT_BYTES = 128 * 1024;
const PREVIEW_TEXT_KIB = 128;

export function resolvePreviewKind(targetFormat: string | null | undefined): PreviewMediaKind | null {
  if (!targetFormat) return null;
  const normalized = targetFormat.trim().toLowerCase().replace(/^\./, '');
  return SAFE_PREVIEW_ALLOWLIST.get(normalized) ?? null;
}

export function isSafePreviewUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('blob:') || (trimmed.startsWith('/') && !trimmed.startsWith('//'))) return true;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

/** Appends `?inline=1` to `/api/storage/file/...` URLs while preserving existing query parameters. */
export function buildInlinePreviewUrl(url: string): string {
  const trimmed = url.trim();
  if (!trimmed || trimmed.startsWith('blob:')) return trimmed;
  if (trimmed.startsWith('/api/storage/file/') && !trimmed.startsWith('//')) {
    const parsed = new URL(trimmed, 'http://localhost');
    parsed.searchParams.set('inline', '1');
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  }
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.pathname.startsWith('/api/storage/file/')) {
      parsed.searchParams.set('inline', '1');
      return parsed.toString();
    }
  } catch {
    return trimmed;
  }
  return trimmed;
}

/** True only for `blob:` URLs or same-origin `/api/storage/file/...` URLs safe for inline PDF embedding. */
export function isTrustedPdfPreviewUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('blob:')) return true;
  if (trimmed.startsWith('/api/storage/file/') && !trimmed.startsWith('//')) {
    try {
      const normalized = new URL(trimmed, 'https://preview.local');
      return normalized.pathname.startsWith('/api/storage/file/');
    } catch {
      return false;
    }
  }
  if (typeof window !== 'undefined') {
    try {
      const parsed = new URL(trimmed);
      return parsed.origin === window.location.origin && parsed.pathname.startsWith('/api/storage/file/');
    } catch {
      return false;
    }
  }
  return false;
}

/** True when `targetFormat` is on the safe inline allowlist and `url` passes preview trust checks. */
export function canPreviewResult(
  targetFormat: string | null | undefined,
  url: string | null | undefined
): boolean {
  if (!url || !isSafePreviewUrl(url)) return false;
  const kind = resolvePreviewKind(targetFormat);
  if (!kind) return false;
  return kind !== 'pdf' || isTrustedPdfPreviewUrl(url);
}

function concatChunks(chunks: readonly Uint8Array[], totalBytes: number): Uint8Array {
  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function readStreamBounded(
  reader: ReadableStreamDefaultReader<Uint8Array>
): Promise<{ text: string; truncated: boolean }> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value || value.byteLength === 0) continue;
    const remaining = MAX_PREVIEW_TEXT_BYTES - total;
    if (value.byteLength > remaining) {
      chunks.push(value.subarray(0, remaining));
      total += remaining;
      truncated = true;
      await reader.cancel().catch(() => undefined);
      break;
    }
    chunks.push(value);
    total += value.byteLength;
  }
  const decoded = new TextDecoder('utf-8', { fatal: false }).decode(concatChunks(chunks, total));
  return { text: decoded, truncated };
}

export async function readBoundedUtf8Preview(
  url: string,
  signal: AbortSignal
): Promise<{ text: string; truncated: boolean }> {
  const response = await fetch(url, { signal });
  if (!response.ok) {
    throw new Error('preview_fetch_failed');
  }
  if (response.body && typeof response.body.getReader === 'function') {
    return readStreamBounded(response.body.getReader());
  }
  const buffer = await response.arrayBuffer();
  const truncated = buffer.byteLength > MAX_PREVIEW_TEXT_BYTES;
  const slice = truncated ? buffer.slice(0, MAX_PREVIEW_TEXT_BYTES) : buffer;
  const text = new TextDecoder('utf-8', { fatal: false }).decode(slice);
  return { text, truncated };
}

type TextPreviewState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; text: string; truncated: boolean }
  | { status: 'error' };

export interface ResultPreviewModalProps {
  open: boolean;
  filename: string;
  targetFormat: string;
  url: string;
  returnFocusTo?: RefObject<HTMLElement | null>;
  onClose: () => void;
}

function PreviewBody({
  kind,
  filename,
  previewUrl,
  textState,
  t,
}: Readonly<{
  kind: PreviewMediaKind | null;
  filename: string;
  previewUrl: string;
  textState: TextPreviewState;
  t: ReturnType<typeof useTranslations<'queue.preview'>>;
}>) {
  if (!kind || !isSafePreviewUrl(previewUrl)) {
    return <p className="text-sm text-ink-3">{t('unsupported')}</p>;
  }
  if (kind === 'image') {
    return <img src={previewUrl} alt={filename} className="max-h-[70vh] max-w-full object-contain mx-auto rounded-xs" />;
  }
  if (kind === 'audio') {
    return (
      <div className="py-6">
        <audio controls src={previewUrl} className="w-full" />
      </div>
    );
  }
  if (kind === 'video') {
    return <video controls src={previewUrl} className="max-h-[70vh] w-full rounded-xs bg-canvas" />;
  }
  if (kind === 'pdf') {
    if (!isTrustedPdfPreviewUrl(previewUrl)) {
      return <p className="text-sm text-ink-3">{t('unsupported')}</p>;
    }
    return (
      <iframe
        src={previewUrl}
        title={filename}
        className="w-full h-[70vh] rounded-xs border border-rule bg-canvas"
      />
    );
  }
  if (textState.status === 'loading' || textState.status === 'idle') {
    return (
      <div className="flex items-center gap-2 py-8 text-sm text-ink-3">
        <Loader2 aria-hidden="true" className="w-4 h-4 animate-spin" />
        <span>{t('loading')}</span>
      </div>
    );
  }
  if (textState.status === 'error') {
    return (
      <p role="alert" className="text-sm text-danger">
        {t('failed')}
      </p>
    );
  }
  return (
    <div className="space-y-2">
      {textState.truncated && (
        <p className="text-xs text-ink-3">{t('truncated', { maxKiB: PREVIEW_TEXT_KIB })}</p>
      )}
      <pre tabIndex={0} className="max-h-[70vh] overflow-auto p-4 rounded-xs bg-canvas border border-rule text-xs font-mono text-ink whitespace-pre-wrap break-words">
        {textState.text}
      </pre>
    </div>
  );
}

export function ResultPreviewModal({
  open,
  filename,
  targetFormat,
  url,
  returnFocusTo,
  onClose,
}: Readonly<ResultPreviewModalProps>) {
  const t = useTranslations('queue.preview');
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const priorFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);
  const downloadHref = useDownloadHref(open ? url : undefined);
  const previewUrl = buildInlinePreviewUrl(url);
  const kind = resolvePreviewKind(targetFormat);
  const [textState, setTextState] = useState<TextPreviewState>({ status: 'idle' });

  useModalDialog(dialogRef, open, onClose);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      priorFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      wasOpenRef.current = true;
      closeButtonRef.current?.focus();
    } else if (!open && wasOpenRef.current) {
      wasOpenRef.current = false;
      const target = returnFocusTo?.current ?? priorFocusRef.current;
      target?.focus();
    }
  }, [open, returnFocusTo]);

  useEffect(() => {
    if (!open || kind !== 'text' || !isSafePreviewUrl(previewUrl)) {
      setTextState((prev) => (prev.status === 'idle' ? prev : { status: 'idle' }));
      return;
    }
    const controller = new AbortController();
    setTextState({ status: 'loading' });
    void readBoundedUtf8Preview(previewUrl, controller.signal)
      .then((result) => setTextState({ status: 'ready', ...result }))
      .catch((error: unknown) => {
        if (error instanceof DOMException && error.name === 'AbortError') return;
        setTextState({ status: 'error' });
      });
    return () => controller.abort();
  }, [open, kind, previewUrl]);

  if (!open) return null;

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      aria-modal="true"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          onClose();
        }
      }}
      className="!m-auto bg-surface rounded-xs border border-rule shadow-elev-2 text-ink max-w-4xl w-[calc(100%-2rem)] p-0 overflow-hidden"
    >
      <div className="flex items-center justify-between gap-3 px-5 py-3.5 border-b border-rule">
        <div className="min-w-0">
          <h2 id={titleId} className="text-base font-semibold text-ink truncate" title={filename}>
            {filename}
          </h2>
          <p className="text-xs text-ink-3">{t('title')}</p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <a
            href={downloadHref}
            download={filename}
            className="btn-primary inline-flex items-center justify-center gap-1.5 min-h-[44px] md:min-h-9 px-3.5 rounded-xs text-sm font-medium"
          >
            <Download aria-hidden="true" className="size-4" />
            <span>{t('download')}</span>
          </a>
          <button
            ref={closeButtonRef}
            type="button"
            onClick={onClose}
            aria-label={t('close')}
            className="min-w-[44px] min-h-[44px] md:min-w-9 md:min-h-9 inline-flex items-center justify-center rounded-xs border border-rule text-ink-3 hover:text-ink hover:border-rule-strong transition-colors cursor-pointer"
          >
            <X aria-hidden="true" className="size-4" />
          </button>
        </div>
      </div>
      <div className="p-5 bg-sunken/30">
        <PreviewBody
          kind={kind}
          filename={filename}
          previewUrl={previewUrl}
          textState={textState}
          t={t}
        />
      </div>
    </dialog>
  );
}
