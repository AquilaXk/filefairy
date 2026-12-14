'use client';

import React, { useEffect, useState, useRef } from 'react';
import { useTranslations } from '#intl';
import { X, Loader2, AlertCircle } from 'lucide-react';
import { useModalDialog } from '@/hooks/useModalDialog';
import { URL_IMPORT_MAX_BYTES } from '@/lib/plan-limits';
import { useFormatBytes } from './i18n/format';
import { useUrlImportErrorWording } from './i18n/error-wording';

export interface UrlImportModalProps {
  isOpen?: boolean;
  onClose: () => void;
  onAddFile?: (file: File) => void;
}

export function decodeHeaderFilename(rawFilename: string): string {
  try {
    return decodeURIComponent(rawFilename);
  } catch {
    return rawFilename;
  }
}

export default function UrlImportModal({
  isOpen = true,
  onClose,
  onAddFile,
}: Readonly<UrlImportModalProps>) {
  const t = useTranslations('urlImport');
  const formatBytes = useFormatBytes();
  const urlImportErrorWording = useUrlImportErrorWording();
  const [url, setUrl] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  const cancelInFlight = () => {
    abortRef.current?.abort();
    abortRef.current = null;
  };

  const handleClose = () => {
    cancelInFlight();
    onClose();
  };

  useEffect(() => {
    if (!isOpen) cancelInFlight();
    return () => cancelInFlight();
  }, [isOpen]);

  useModalDialog(dialogRef, isOpen, handleClose);

  if (!isOpen) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const targetUrl = url.trim();
    if (!targetUrl) return;

    setLoading(true);
    setError(null);
    try {
      new URL(targetUrl);
    } catch {
      setError(t('invalidUrl'));
      setLoading(false);
      return;
    }

    cancelInFlight();
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const response = await fetch('/api/fetch-url', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: targetUrl }),
        signal: controller.signal,
      });

      if (controller.signal.aborted) return;

      if (!response.ok) {
        const payload: unknown = await response.json().catch(() => ({}));
        if (controller.signal.aborted) return;
        setError(urlImportErrorWording(payload, response.status));
        return;
      }

      const rawFilename = response.headers.get('X-Filename');
      const filename = rawFilename
        ? decodeHeaderFilename(rawFilename)
        : targetUrl.split('/').pop()?.split('?')[0] || 'remote_file.bin';

      const blob = await response.blob();
      if (controller.signal.aborted) return;
      const file = new File([blob], filename, { type: blob.type || 'application/octet-stream' });

      onAddFile?.(file);
      onClose();
    } catch {
      if (controller.signal.aborted) return;
      setError(t('networkError'));
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        setLoading(false);
      }
    }
  };

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="url-import-heading"
      className="w-[calc(100dvw-1.5rem)] max-w-lg rounded-xs p-0 bg-surface text-ink text-left border border-rule shadow-elev-2 overflow-hidden"
    >
      <div className="px-5 py-4 border-b border-rule flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 id="url-import-heading" className="text-lg font-semibold leading-snug text-ink">
            {t('heading')}
          </h2>
          <p className="text-sm font-normal text-ink-3 mt-1">
            {t('intro', { size: formatBytes(URL_IMPORT_MAX_BYTES) })}
          </p>
        </div>
        <button
          type="button"
          onClick={handleClose}
          aria-label={t('close')}
          className="min-w-[44px] min-h-[44px] md:min-w-9 md:min-h-9 inline-flex items-center justify-center rounded-xs border border-rule text-ink-3 hover:text-ink hover:border-rule-strong transition-colors cursor-pointer shrink-0"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <form
        onSubmit={(e) => {
          void handleSubmit(e);
        }}
      >
        <div className="p-5 space-y-4">
          <div>
            <label
              htmlFor="url-input"
              className="block text-sm font-medium leading-snug text-ink mb-1.5"
            >
              {t('label')}
            </label>
            <input
              id="url-input"
              type="url"
              required
              placeholder="https://example.com/document.pdf"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              className="w-full min-h-[44px] px-3.5 text-base md:text-sm font-normal bg-surface/80 border border-rule-strong rounded-xs text-ink placeholder-ink-3 focus:border-accent"
            />
          </div>

          {error && (
            <div className="flex items-start gap-2 p-3 rounded-xs bg-danger-soft border border-danger-edge text-danger text-xs">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <p role="alert" className="min-w-0">{error}</p>
            </div>
          )}
        </div>

        <div className="px-5 py-3.5 bg-sunken/50 border-t border-rule flex items-center justify-end gap-2.5">
          <button
            type="button"
            onClick={handleClose}
            className="min-h-[44px] md:min-h-[40px] px-4 rounded-xs border border-rule text-sm font-medium text-ink-2 hover:text-ink hover:border-rule-strong transition-colors cursor-pointer"
          >
            {t('cancel')}
          </button>
          <button
            type="submit"
            disabled={loading || !url.trim()}
            className="btn-primary min-h-[44px] md:min-h-[40px] px-5 inline-flex items-center gap-2 text-sm font-medium disabled:opacity-50 disabled:cursor-not-allowed rounded-xs cursor-pointer"
          >
            {loading ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>{t('fetching')}</span>
              </>
            ) : (
              <span>{t('submit')}</span>
            )}
          </button>
        </div>
      </form>
    </dialog>
  );
}
