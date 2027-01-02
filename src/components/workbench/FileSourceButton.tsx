'use client';

import React, { useEffect, useRef, useState } from 'react';
import { useTranslations } from '#intl';
import { AlertCircle, ChevronDown, Cloud, CloudDownload, Globe, HardDrive, Loader2, Upload, X } from 'lucide-react';
import {
  CloudPickerError,
  getEnabledCloudPickers,
  pickFileFromCloudProvider,
  readCloudPickerConfig,
  type CloudPickerConfig,
  type CloudPickerErrorCode,
  type CloudPickerProviderId,
} from '@/lib/cloud-pickers';
import { warnBrowserFailure } from '@/lib/browser-failure';
import { URL_IMPORT_MAX_BYTES } from '@/lib/plan-limits';
import ByosImportModal from '../ByosImportModal';
import UrlImportModal from '../UrlImportModal';
import { useFormatBytes } from '../i18n/format';
import { usePopoverDismiss } from './usePopoverDismiss';

/** How the split button reads: the drop zone's primary "select file" or the file bar's secondary "add more files". */
const VARIANTS = {
  primary: {
    main: 'btn-primary min-h-[48px] px-6 text-base sm:text-lg font-medium rounded-l-xs',
    toggle: 'btn-primary min-h-[48px] w-12 border-l border-on-accent/25 rounded-r-xs',
    menu: 'top-full mt-2',
  },
  secondary: {
    main: 'min-h-[44px] md:min-h-[40px] px-3.5 text-sm font-medium rounded-l-xs border border-rule bg-canvas text-ink hover:border-rule-strong',
    toggle: 'min-h-[44px] md:min-h-[40px] w-11 border border-l-0 border-rule bg-canvas text-ink rounded-r-xs hover:border-rule-strong',
    menu: 'bottom-full mb-2',
  },
} as const;

interface FileSourceButtonProps {
  label: string;
  variant: keyof typeof VARIANTS;
  disabled?: boolean;
  /** Opens the device file picker. */
  onPickDevice: () => void;
  /** Receives a file imported from a link or cloud storage. */
  onImportFile: (file: File) => void;
  /** Optional explicit cloud-picker config override (primarily for tests); defaults to `readCloudPickerConfig()`. */
  cloudPickerConfig?: CloudPickerConfig;
  className?: string;
}

/** Where focus lands when the menu opens: its first item from a click, Enter, Space or Down, its last from Up. */
type MenuState = 'closed' | 'first' | 'last';

const itemIndexFor = (state: Exclude<MenuState, 'closed'>, count: number) => (state === 'first' ? 0 : count - 1);

/** The item a key moves focus to within the menu, by the menu button pattern of the WAI-ARIA Authoring Practices. */
function nextItemIndex(key: string, current: number, count: number): number | null {
  switch (key) {
    case 'ArrowDown':
      return (current + 1) % count;
    case 'ArrowUp':
      return (current - 1 + count) % count;
    case 'Home':
      return 0;
    case 'End':
      return count - 1;
    default:
      return null;
  }
}

const CLOUD_PROVIDER_LABEL_KEY: Readonly<
  Record<CloudPickerProviderId, 'fromGoogleDrive' | 'fromDropbox' | 'fromOneDrive'>
> = {
  googleDrive: 'fromGoogleDrive',
  dropbox: 'fromDropbox',
  onedrive: 'fromOneDrive',
};

function resolveCloudPickerErrorMessage(
  code: CloudPickerErrorCode,
  t: ReturnType<typeof useTranslations<'hero.dropzone'>>,
  formattedMaxSize: string
): string {
  switch (code) {
    case 'file_too_large':
      return t('cloudPickerErrors.fileTooLarge', { size: formattedMaxSize });
    case 'unsupported_type':
      return t('cloudPickerErrors.unsupportedType');
    case 'sdk_load_failed':
      return t('cloudPickerErrors.sdkLoadFailed');
    case 'invalid_url':
    case 'download_failed':
    case 'not_configured':
    case 'cancelled':
      return t('cloudPickerErrors.downloadFailed');
  }
}

/**
 * A split button: the device picker on the main part, and a menu of the other file sources (device, link, BYOS, and any
 * configured consumer cloud-drive pickers) on the chevron, following the WAI-ARIA Authoring Practices menu button pattern.
 */
export default function FileSourceButton({
  label,
  variant,
  disabled = false,
  onPickDevice,
  onImportFile,
  cloudPickerConfig,
  className = '',
}: Readonly<FileSourceButtonProps>) {
  const t = useTranslations('hero.dropzone');
  const formatBytes = useFormatBytes();
  const [menu, setMenu] = useState<MenuState>('closed');
  const [isUrlModalOpen, setIsUrlModalOpen] = useState(false);
  const [isByosModalOpen, setIsByosModalOpen] = useState(false);
  const [pickingCloudProvider, setPickingCloudProvider] = useState<CloudPickerProviderId | null>(null);
  const [pickerError, setPickerError] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const itemsRef = useRef<HTMLButtonElement[]>([]);
  const abortRef = useRef<AbortController | null>(null);
  const styles = VARIANTS[variant];
  const isMenuOpen = menu !== 'closed';
  const effectiveConfig = cloudPickerConfig ?? readCloudPickerConfig();
  const enabledCloudProviders = getEnabledCloudPickers(effectiveConfig);
  const isBusy = disabled || pickingCloudProvider !== null;

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  usePopoverDismiss({
    isOpen: isMenuOpen,
    triggerRef: toggleRef,
    insideRefs: [rootRef],
    leavesOnTab: () => Boolean(menuRef.current?.contains(document.activeElement)),
    onClose: () => setMenu('closed'),
  });

  useEffect(() => {
    if (menu === 'closed') return;
    const items = itemsRef.current;
    items[itemIndexFor(menu, items.length)]?.focus();
  }, [menu]);

  const closeToToggle = () => {
    setMenu('closed');
    toggleRef.current?.focus();
  };

  const handleToggleKey = (event: React.KeyboardEvent) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const next = event.key === 'ArrowDown' ? 'first' : 'last';
    if (isMenuOpen) itemsRef.current[itemIndexFor(next, itemsRef.current.length)]?.focus();
    else setMenu(next);
  };

  const handleMenuKey = (event: React.KeyboardEvent) => {
    const items = itemsRef.current;
    const next = nextItemIndex(event.key, items.indexOf(document.activeElement as HTMLButtonElement), items.length);
    if (next === null) return;
    event.preventDefault();
    items[next]?.focus();
  };

  const choose = (action: () => void) => () => {
    setPickerError(null);
    closeToToggle();
    action();
  };

  const handleCloudPick = async (provider: CloudPickerProviderId) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setPickingCloudProvider(provider);
    setPickerError(null);
    try {
      const file = await pickFileFromCloudProvider(provider, {
        config: effectiveConfig,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      onImportFile(file);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof CloudPickerError) {
        if (error.code === 'cancelled') return;
        setPickerError(resolveCloudPickerErrorMessage(error.code, t, formatBytes(URL_IMPORT_MAX_BYTES)));
        return;
      }
      warnBrowserFailure(`Cloud picker import (${provider}) failed`, error);
      setPickerError(t('cloudPickerErrors.downloadFailed'));
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        setPickingCloudProvider(null);
      }
    }
  };

  const menuItemClass =
    'min-h-[44px] md:min-h-8 w-full px-1.5 text-sm text-ink-2 hover:bg-sunken hover:text-ink flex items-center gap-2 transition-colors cursor-pointer';
  const menuItems = [
    { key: 'device', Icon: HardDrive, text: t('fromDevice'), action: onPickDevice },
    { key: 'url', Icon: Globe, text: t('fromUrl'), action: () => setIsUrlModalOpen(true) },
    { key: 'cloud', Icon: Cloud, text: t('fromCloudStorage'), action: () => setIsByosModalOpen(true) },
    ...enabledCloudProviders.map((provider) => ({
      key: `picker-${provider}`,
      Icon: CloudDownload,
      text: t(CLOUD_PROVIDER_LABEL_KEY[provider]),
      action: () => {
        void handleCloudPick(provider);
      },
    })),
  ];
  itemsRef.current.length = menuItems.length;

  return (
    <div ref={rootRef} className={`relative inline-flex flex-col items-stretch ${className}`}>
      <div className="inline-flex items-stretch w-full">
        <button
          type="button"
          disabled={isBusy}
          onClick={onPickDevice}
          className={`${styles.main} flex-1 inline-flex items-center justify-center gap-2 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed`}
        >
          {pickingCloudProvider ? (
            <Loader2 aria-hidden="true" className="size-4 shrink-0 animate-spin" />
          ) : (
            <Upload aria-hidden="true" className="size-4 shrink-0" />
          )}
          <span>{pickingCloudProvider ? t('importingFromCloud') : label}</span>
        </button>
        <button
          ref={toggleRef}
          type="button"
          disabled={isBusy}
          onClick={() => setMenu(isMenuOpen ? 'closed' : 'first')}
          onKeyDown={handleToggleKey}
          aria-label={t('moreSources')}
          aria-haspopup="menu"
          aria-expanded={isMenuOpen}
          className={`${styles.toggle} inline-flex items-center justify-center transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed`}
        >
          <ChevronDown aria-hidden="true" className={`size-4 transition-transform duration-200 ${isMenuOpen ? 'rotate-180' : ''}`} />
        </button>
      </div>

      {isMenuOpen && (
        <div
          ref={menuRef}
          role="menu"
          aria-label={t('sourcesMenu')}
          onKeyDown={handleMenuKey}
          onMouseDown={(event) => event.preventDefault()}
          className={`absolute right-0 ${styles.menu} w-56 max-w-[calc(100dvw-2rem)] rounded-xs bg-surface border border-rule shadow-elev-1 p-1 z-40 text-left`}
        >
          {menuItems.map(({ key, Icon, text, action }, index) => (
            <button
              key={key}
              ref={(node) => {
                if (node) itemsRef.current[index] = node;
              }}
              type="button"
              role="menuitem"
              tabIndex={-1}
              onClick={choose(action)}
              className={menuItemClass}
            >
              <Icon aria-hidden="true" className="size-4 text-ink-3 shrink-0" />
              <span className="truncate">{text}</span>
            </button>
          ))}
        </div>
      )}

      {pickerError && (
        <div className="mt-2 flex items-start justify-between gap-2 p-2.5 rounded-xs bg-danger-soft border border-danger-edge text-danger text-xs text-left">
          <div className="flex items-start gap-2 min-w-0">
            <AlertCircle aria-hidden="true" className="size-4 shrink-0 mt-0.5" />
            <p role="alert" className="min-w-0 break-words">
              {pickerError}
            </p>
          </div>
          <button
            type="button"
            onClick={() => setPickerError(null)}
            aria-label={t('cloudPickerErrors.dismiss')}
            className="shrink-0 p-1 rounded-xs hover:opacity-80 cursor-pointer"
          >
            <X aria-hidden="true" className="size-3.5" />
          </button>
        </div>
      )}

      {isUrlModalOpen && (
        <UrlImportModal isOpen onAddFile={onImportFile} onClose={() => setIsUrlModalOpen(false)} />
      )}
      {isByosModalOpen && (
        <ByosImportModal isOpen onAddFile={onImportFile} onClose={() => setIsByosModalOpen(false)} />
      )}
    </div>
  );
}
