'use client';

import React, { useEffect, useRef, useState } from 'react';
import { useTranslations } from '#intl';
import { AlertCircle, Cloud, FolderOpen, Loader2, X } from 'lucide-react';
import { Link } from '@/i18n/navigation';
import { useModalDialog } from '@/hooks/useModalDialog';
import { URL_IMPORT_MAX_BYTES } from '@/lib/plan-limits';
import {
  parseSavedCredentialsResponse,
  type SavedStorageCredentialOption,
} from './job-builder/job-builder-snippets';
import { decodeHeaderFilename } from './UrlImportModal';
import { useFormatBytes } from './i18n/format';
import { INPUT_CLASS, LABEL_CLASS, SELECT_CLASS } from './workbench/options/section-primitives';

export interface ByosImportModalProps {
  isOpen?: boolean;
  onClose: () => void;
  onAddFile?: (file: File) => void;
}

interface RemoteObjectEntry {
  key: string;
  size: number;
}

type CredentialsLoadState = 'loading' | 'unauthenticated' | 'ready' | 'error';
type ByosT = ReturnType<typeof useTranslations<'urlImport.byos'>>;

function ByosObjectList({
  entries,
  selectedKey,
  onSelectKey,
  formatBytes,
  t,
}: Readonly<{
  entries: readonly RemoteObjectEntry[];
  selectedKey: string;
  onSelectKey: (key: string) => void;
  formatBytes: (bytes: number) => string;
  t: ByosT;
}>) {
  return (
    <div className="rounded-xs border border-rule bg-canvas max-h-48 overflow-y-auto">
      {entries.length === 0 ? (
        <p className="p-3 text-xs text-ink-3">{t('emptyFolder')}</p>
      ) : (
        <ul className="divide-y divide-rule">
          {entries.map((entry) => {
            const active = selectedKey === entry.key;
            return (
              <li key={entry.key}>
                <button
                  type="button"
                  onClick={() => onSelectKey(entry.key)}
                  className={`w-full min-h-[44px] px-3 py-2 flex items-center justify-between gap-2 text-left text-[13px] transition-colors cursor-pointer ${
                    active ? 'bg-accent-soft text-accent-ink font-semibold' : 'text-ink hover:bg-sunken'
                  }`}
                >
                  <span className="font-mono truncate">{entry.key}</span>
                  <span className="text-xs text-ink-3 tabular-nums shrink-0">{formatBytes(entry.size)}</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function ByosEmptyStates({
  credState,
  hasCredentials,
  t,
}: Readonly<{
  credState: CredentialsLoadState;
  hasCredentials: boolean;
  t: ByosT;
}>) {
  if (credState === 'loading') {
    return (
      <div className="flex items-center gap-2 py-6 text-sm text-ink-3">
        <Loader2 aria-hidden="true" className="w-4 h-4 animate-spin" />
        <span>{t('loadingCredentials')}</span>
      </div>
    );
  }
  if (credState === 'unauthenticated') {
    return (
      <div className="space-y-3">
        <p className="text-sm text-ink-2">{t('signInRequired')}</p>
        <Link href="/auth" className="btn-primary min-h-[44px] inline-flex items-center px-4 rounded-xs text-sm font-medium">
          {t('signInAction')}
        </Link>
      </div>
    );
  }
  if (credState === 'error') {
    return <p role="alert" className="text-sm text-danger">{t('loadCredentialsFailed')}</p>;
  }
  if (!hasCredentials) {
    return (
      <div className="space-y-3">
        <p className="text-sm text-ink-2">{t('noCredentials')}</p>
        <Link href="/dashboard" className="btn-primary min-h-[44px] inline-flex items-center px-4 rounded-xs text-sm font-medium">
          {t('manageCredentials')}
        </Link>
      </div>
    );
  }
  return null;
}

function parseListedEntries(body: unknown): RemoteObjectEntry[] {
  const raw = (body as { entries?: unknown } | null)?.entries;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (item): item is RemoteObjectEntry =>
        Boolean(item) &&
        typeof item === 'object' &&
        typeof (item as RemoteObjectEntry).key === 'string' &&
        typeof (item as RemoteObjectEntry).size === 'number'
    )
    .slice(0, 100);
}

interface ByosImportFormProps {
  credentials: readonly SavedStorageCredentialOption[];
  selectedCredId: string;
  prefix: string;
  objectKey: string;
  entries: readonly RemoteObjectEntry[];
  listedOnce: boolean;
  listing: boolean;
  importing: boolean;
  error: string | null;
  formatBytes: (bytes: number) => string;
  t: ByosT;
  onSelectCred: (id: string) => void;
  onChangePrefix: (value: string) => void;
  onChangeKey: (value: string) => void;
  onBrowse: () => void;
  onImport: (event: React.FormEvent) => void;
  onClose: () => void;
}

function ByosImportForm({
  credentials,
  selectedCredId,
  prefix,
  objectKey,
  entries,
  listedOnce,
  listing,
  importing,
  error,
  formatBytes,
  t,
  onSelectCred,
  onChangePrefix,
  onChangeKey,
  onBrowse,
  onImport,
  onClose,
}: Readonly<ByosImportFormProps>) {
  return (
    <form onSubmit={onImport} className="flex flex-col flex-1 min-h-0">
      <div className="flex-1 min-h-0 overflow-y-auto p-5 space-y-4">
        <div>
          <label htmlFor="byos-cred-select" className={LABEL_CLASS}>
            {t('credentialLabel')}
          </label>
          <select
            id="byos-cred-select"
            value={selectedCredId}
            onChange={(e) => onSelectCred(e.target.value)}
            className={`${SELECT_CLASS} cursor-pointer`}
          >
            {credentials.map((cred) => (
              <option key={cred.id} value={cred.id}>
                {cred.name ? `${cred.name} (${cred.providerType})` : `${cred.providerType} (${cred.id})`}
              </option>
            ))}
          </select>
        </div>

        <div className="flex flex-col sm:flex-row gap-2 sm:items-end">
          <div className="flex-1 min-w-0">
            <label htmlFor="byos-prefix-input" className={LABEL_CLASS}>
              {t('prefixLabel')}
            </label>
            <input
              id="byos-prefix-input"
              type="text"
              value={prefix}
              onChange={(e) => onChangePrefix(e.target.value)}
              placeholder={t('prefixPlaceholder')}
              className={INPUT_CLASS}
            />
          </div>
          <button
            type="button"
            disabled={listing || !selectedCredId}
            onClick={onBrowse}
            className="min-h-[44px] px-4 inline-flex items-center justify-center gap-1.5 rounded-xs border border-rule bg-sunken text-sm font-medium text-ink hover:border-rule-strong disabled:opacity-50 transition-colors cursor-pointer shrink-0"
          >
            {listing ? <Loader2 className="w-4 h-4 animate-spin" /> : <FolderOpen className="w-4 h-4" />}
            <span>{listing ? t('listing') : t('browse')}</span>
          </button>
        </div>

        {listedOnce && (
          <ByosObjectList
            entries={entries}
            selectedKey={objectKey}
            onSelectKey={onChangeKey}
            formatBytes={formatBytes}
            t={t}
          />
        )}

        <div>
          <label htmlFor="byos-key-input" className={LABEL_CLASS}>
            {t('keyLabel')}
          </label>
          <input
            id="byos-key-input"
            type="text"
            required
            value={objectKey}
            onChange={(e) => onChangeKey(e.target.value)}
            placeholder={t('keyPlaceholder')}
            className={`${INPUT_CLASS} font-mono md:text-[13px]`}
          />
        </div>

        {error && (
          <div className="flex items-start gap-2 p-3 rounded-xs bg-danger-soft border border-danger-edge text-danger text-xs">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
            <p role="alert" className="min-w-0">{error}</p>
          </div>
        )}
      </div>

      <div className="shrink-0 px-5 py-3.5 bg-sunken/50 border-t border-rule flex items-center justify-end gap-2.5">
        <button
          type="button"
          onClick={onClose}
          className="min-h-[44px] md:min-h-[40px] px-4 rounded-xs border border-rule text-sm font-medium text-ink-2 hover:text-ink hover:border-rule-strong transition-colors cursor-pointer"
        >
          {t('cancel')}
        </button>
        <button
          type="submit"
          disabled={importing || !selectedCredId || !objectKey.trim()}
          className="btn-primary min-h-[44px] md:min-h-[40px] px-5 inline-flex items-center gap-2 text-sm font-medium disabled:opacity-50 disabled:cursor-not-allowed rounded-xs cursor-pointer"
        >
          {importing ? (
            <>
              <Loader2 className="w-4 h-4 animate-spin" />
              <span>{t('importing')}</span>
            </>
          ) : (
            <span>{t('submit')}</span>
          )}
        </button>
      </div>
    </form>
  );
}

export default function ByosImportModal({
  isOpen = true,
  onClose,
  onAddFile,
}: Readonly<ByosImportModalProps>) {
  const t = useTranslations('urlImport.byos');
  const formatBytes = useFormatBytes();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  const [credState, setCredState] = useState<CredentialsLoadState>('loading');
  const [credentials, setCredentials] = useState<SavedStorageCredentialOption[]>([]);
  const [selectedCredId, setSelectedCredId] = useState('');
  const [prefix, setPrefix] = useState('');
  const [objectKey, setObjectKey] = useState('');
  const [entries, setEntries] = useState<RemoteObjectEntry[]>([]);
  const [listedOnce, setListedOnce] = useState(false);
  const [listing, setListing] = useState(false);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const cancelInFlight = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setListing(false);
    setImporting(false);
  };

  const handleClose = () => {
    cancelInFlight();
    onClose();
  };

  useModalDialog(dialogRef, isOpen, handleClose);

  useEffect(() => {
    if (!isOpen) {
      cancelInFlight();
      return;
    }
    const controller = new AbortController();
    abortRef.current = controller;
    setCredState('loading');
    setError(null);
    void fetch('/api/v1/storage/credentials', { signal: controller.signal })
      .then(async (res) => {
        if (controller.signal.aborted) return;
        if (res.status === 401 || res.status === 403) {
          setCredState('unauthenticated');
          return;
        }
        if (!res.ok) {
          setCredState('error');
          return;
        }
        const parsed = parseSavedCredentialsResponse(await res.json().catch(() => null)).filter(
          (cred) => cred.providerType !== 'http'
        );
        if (controller.signal.aborted) return;
        setCredentials(parsed);
        setSelectedCredId((prev) => (parsed.some((c) => c.id === prev) ? prev : (parsed[0]?.id ?? '')));
        setCredState('ready');
      })
      .catch(() => {
        if (!controller.signal.aborted) setCredState('error');
      });
    return () => {
      controller.abort();
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [isOpen]);

  if (!isOpen) return null;

  const handleBrowse = async () => {
    if (!selectedCredId) return;
    cancelInFlight();
    const controller = new AbortController();
    abortRef.current = controller;
    setListing(true);
    setError(null);
    try {
      const res = await fetch('/api/storage/byos/list', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ credentialId: selectedCredId, prefix: prefix.trim() }),
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (!res.ok) {
        setError(t('listFailed'));
        return;
      }
      const data: unknown = await res.json().catch(() => null);
      if (controller.signal.aborted) return;
      setEntries(parseListedEntries(data));
      setListedOnce(true);
    } catch {
      if (!controller.signal.aborted) setError(t('listFailed'));
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        setListing(false);
      }
    }
  };

  const handleImport = async (event: React.FormEvent) => {
    event.preventDefault();
    const targetKey = objectKey.trim();
    if (!selectedCredId || !targetKey) return;
    cancelInFlight();
    const controller = new AbortController();
    abortRef.current = controller;
    setImporting(true);
    setError(null);
    try {
      const res = await fetch('/api/storage/byos/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ credentialId: selectedCredId, key: targetKey }),
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (!res.ok) {
        setError(res.status === 413 ? t('tooLarge', { size: formatBytes(URL_IMPORT_MAX_BYTES) }) : t('importFailed'));
        return;
      }
      const rawFilename = res.headers.get('X-Filename');
      const filename = rawFilename
        ? decodeHeaderFilename(rawFilename)
        : targetKey.split('/').pop() || 'cloud_file.bin';
      const blob = await res.blob();
      if (controller.signal.aborted) return;
      onAddFile?.(new File([blob], filename, { type: blob.type || 'application/octet-stream' }));
      onClose();
    } catch {
      if (!controller.signal.aborted) setError(t('importFailed'));
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        setImporting(false);
      }
    }
  };

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="byos-import-heading"
      className="w-[calc(100dvw-1.5rem)] max-w-xl max-h-[calc(100dvh-2rem)] rounded-xs p-0 bg-surface text-ink text-left border border-rule shadow-elev-2 overflow-hidden open:flex open:flex-col"
    >
      <div className="shrink-0 px-5 py-4 border-b border-rule flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 id="byos-import-heading" className="text-lg font-semibold leading-snug text-ink flex items-center gap-2">
            <Cloud aria-hidden="true" className="size-4 text-accent-ink shrink-0" />
            <span>{t('heading')}</span>
          </h2>
          <p className="text-sm font-normal text-ink-3 mt-1">{t('intro', { size: formatBytes(URL_IMPORT_MAX_BYTES) })}</p>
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

      {credState === 'ready' && credentials.length > 0 ? (
        <ByosImportForm
          credentials={credentials}
          selectedCredId={selectedCredId}
          prefix={prefix}
          objectKey={objectKey}
          entries={entries}
          listedOnce={listedOnce}
          listing={listing}
          importing={importing}
          error={error}
          formatBytes={formatBytes}
          t={t}
          onSelectCred={(nextId) => {
            cancelInFlight();
            setSelectedCredId(nextId);
            setEntries([]);
            setListedOnce(false);
            setError(null);
          }}
          onChangePrefix={setPrefix}
          onChangeKey={setObjectKey}
          onBrowse={() => void handleBrowse()}
          onImport={(event) => void handleImport(event)}
          onClose={handleClose}
        />
      ) : (
        <div className="flex-1 min-h-0 overflow-y-auto p-5">
          <ByosEmptyStates credState={credState} hasCredentials={credentials.length > 0} t={t} />
        </div>
      )}
    </dialog>
  );
}
