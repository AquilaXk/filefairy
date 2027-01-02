'use client';

import React from 'react';
import { useLocale, useTranslations } from '#intl';
import { OCR_LANGUAGES } from '@/lib/conversions/ocr-languages';
import {
  HELP_TEXT_CLASS,
  INLINE_LABEL_CLASS,
  INPUT_CLASS,
  SELECT_CLASS,
  SLIDER_VALUE_CLASS,
  RANGE_CLASS,
  rangeFill,
  LABEL_CLASS,
  parseOptionalNonNegativeInt,
  SECTION_HEADING_CLASS,
  type SectionProps,
} from './section-primitives';
import { getPasswordValidationError, type PasswordMode } from './options-capabilities';

/** Message-backed primary OCR language keys (`options.document.ocrLanguages.<code>`). */
const MESSAGE_OCR_LANGUAGES = new Set(['eng', 'auto', 'kor', 'jpn', 'chi_sim', 'deu', 'fra', 'spa']);

/** All 36 production-installed Tesseract languages (plus `auto`), primary choices first. */
export const OCR_LANGUAGE_CHOICES = [
  'eng',
  'auto',
  'kor',
  'jpn',
  'chi_sim',
  'chi_tra',
  'deu',
  'fra',
  'spa',
  'ara',
  'ben',
  'bul',
  'ces',
  'dan',
  'ell',
  'fas',
  'fin',
  'heb',
  'hin',
  'hrv',
  'hun',
  'ind',
  'ita',
  'msa',
  'nld',
  'nor',
  'pol',
  'por',
  'ron',
  'rus',
  'slk',
  'swe',
  'tam',
  'tha',
  'tur',
  'ukr',
  'vie',
] as const;

const OCR_BCP47_OVERRIDES: Readonly<Record<string, string>> = {
  chi_sim: 'zh-Hans',
  chi_tra: 'zh-Hant',
};

const OCR_LANGUAGE_BY_CODE = new Map(OCR_LANGUAGES.map((entry) => [entry.traineddata, entry]));
const displayNamesCache = new Map<string, Intl.DisplayNames | null>();

function getLanguageDisplayNames(locale: string): Intl.DisplayNames | null {
  if (displayNamesCache.has(locale)) {
    return displayNamesCache.get(locale) ?? null;
  }
  let resolved: Intl.DisplayNames | null = null;
  if (typeof Intl !== 'undefined' && typeof Intl.DisplayNames === 'function') {
    try {
      resolved = new Intl.DisplayNames([locale], { type: 'language' });
    } catch {
      resolved = null;
    }
  }
  displayNamesCache.set(locale, resolved);
  return resolved;
}

function formatOcrLanguageLabel(
  code: (typeof OCR_LANGUAGE_CHOICES)[number],
  locale: string,
  t: ReturnType<typeof useTranslations<'options.document'>>
): string {
  if (MESSAGE_OCR_LANGUAGES.has(code)) {
    return t(`ocrLanguages.${code as 'eng' | 'auto' | 'kor' | 'jpn' | 'chi_sim' | 'deu' | 'fra' | 'spa'}`);
  }
  const entry = OCR_LANGUAGE_BY_CODE.get(code);
  const tag = OCR_BCP47_OVERRIDES[code] ?? entry?.iso639_1 ?? code;
  const localized = getLanguageDisplayNames(locale)?.of(tag);
  return localized || entry?.name || code;
}

const OCR_MODE_CHOICES = ['skip_text', 'redo', 'force'] as const;

const DELIMITER_CHOICES: ReadonlyArray<{ value: string; key: 'comma' | 'semicolon' | 'tab' | 'pipe' }> = [
  { value: ',', key: 'comma' },
  { value: ';', key: 'semicolon' },
  { value: '\t', key: 'tab' },
  { value: '|', key: 'pipe' },
];

export interface DocumentOptionsSectionProps extends SectionProps {
  canSelectPages: boolean;
  canConfigureLayout: boolean;
  canSelectHtmlPdfEngine?: boolean;
  canConfigureOcr: boolean;
  ocrAlwaysEnabled?: boolean;
  canConfigureOcrPdfOptions?: boolean;
  canConfigurePdfOptimize?: boolean;
  canConfigurePdfa?: boolean;
}

function OcrOptionsFields({
  options,
  onChange,
  ocrAlwaysEnabled,
  canConfigureOcrPdfOptions,
}: Readonly<SectionProps & { ocrAlwaysEnabled: boolean; canConfigureOcrPdfOptions: boolean }>) {
  const t = useTranslations('options.document');
  const locale = useLocale();
  const ocrActive = Boolean(options.ocrEnabled);
  const showDeskew = !ocrAlwaysEnabled && ocrActive;
  const showPdfOcrExtras = canConfigureOcrPdfOptions && ocrActive;
  const currentOcrMode = options.ocrMode === 'skip-text' ? 'skip_text' : (options.ocrMode ?? 'skip_text');

  return (
    <div className="space-y-3">
      {ocrAlwaysEnabled ? (
        <p className="text-xs font-normal leading-relaxed text-ink-3">
          {t('ocrAutomatic')}
        </p>
      ) : (
        <div className="flex items-center gap-3 min-h-[44px]">
          <input
            id="opt-doc-ocr"
            type="checkbox"
            checked={ocrActive}
            onChange={(e) => {
              const checked = e.target.checked;
              onChange({
                ...options,
                ocrEnabled: checked ? true : undefined,
                ocrLanguage: checked ? options.ocrLanguage || 'eng' : undefined,
                ...(checked ? {} : {
                  ...(options.ocrDeskew !== undefined ? { ocrDeskew: undefined } : {}),
                  ...(options.ocrMode !== undefined ? { ocrMode: undefined } : {}),
                  ...(options.ocrDetectOrientation !== undefined ? { ocrDetectOrientation: undefined } : {}),
                }),
              });
            }}
            className="size-4 accent-accent cursor-pointer"
          />
          <label htmlFor="opt-doc-ocr" className="text-sm font-normal text-ink cursor-pointer select-none">
            {t('ocrEnable')}
          </label>
        </div>
      )}
      <div className={showPdfOcrExtras ? 'grid grid-cols-1 sm:grid-cols-2 gap-4' : 'max-w-xs'}>
        <div>
          <label htmlFor="opt-doc-ocr-lang" className={LABEL_CLASS}>{t('ocrLanguage')}</label>
          <select
            id="opt-doc-ocr-lang"
            disabled={!ocrAlwaysEnabled && !ocrActive}
            value={options.ocrLanguage || 'eng'}
            onChange={(e) => onChange({ ...options, ocrLanguage: e.target.value })}
            className={`${SELECT_CLASS} disabled:opacity-50`}
          >
            {OCR_LANGUAGE_CHOICES.map((code) => (
              <option key={code} value={code}>{formatOcrLanguageLabel(code, locale, t)}</option>
            ))}
          </select>
        </div>
        {showPdfOcrExtras && (
          <div>
            <label htmlFor="opt-doc-ocr-mode" className={LABEL_CLASS}>{t('ocrMode')}</label>
            <select
              id="opt-doc-ocr-mode"
              value={currentOcrMode}
              onChange={(e) =>
                onChange({ ...options, ocrMode: e.target.value as 'skip_text' | 'redo' | 'force' })
              }
              className={SELECT_CLASS}
            >
              {OCR_MODE_CHOICES.map((mode) => (
                <option key={mode} value={mode}>{t(`ocrModes.${mode}`)}</option>
              ))}
            </select>
          </div>
        )}
      </div>
      {showDeskew && (
        <div>
          <div className="flex items-center gap-3 min-h-[44px]">
            <input
              id="opt-doc-ocr-deskew"
              type="checkbox"
              checked={options.ocrDeskew === true}
              aria-describedby="opt-doc-ocr-deskew-help"
              onChange={(e) => onChange({ ...options, ocrDeskew: e.target.checked ? true : undefined })}
              className="size-4 accent-accent cursor-pointer"
            />
            <label htmlFor="opt-doc-ocr-deskew" className="text-sm font-normal text-ink cursor-pointer select-none">
              {t('ocrDeskew')}
            </label>
          </div>
          <p id="opt-doc-ocr-deskew-help" className="text-xs font-normal leading-relaxed text-ink-3">
            {t('ocrDeskewHelp')}
          </p>
        </div>
      )}
      {showPdfOcrExtras && (
        <div>
          <div className="flex items-center gap-3 min-h-[44px]">
            <input
              id="opt-doc-ocr-orient"
              type="checkbox"
              checked={options.ocrDetectOrientation === true}
              aria-describedby="opt-doc-ocr-orient-help"
              onChange={(e) => onChange({ ...options, ocrDetectOrientation: e.target.checked ? true : undefined })}
              className="size-4 accent-accent cursor-pointer"
            />
            <label htmlFor="opt-doc-ocr-orient" className="text-sm font-normal text-ink cursor-pointer select-none">
              {t('ocrDetectOrientation')}
            </label>
          </div>
          <p id="opt-doc-ocr-orient-help" className="text-xs font-normal leading-relaxed text-ink-3">
            {t('ocrDetectOrientationHelp')}
          </p>
        </div>
      )}
    </div>
  );
}

function PdfOptimizeAndPdfaFields({
  options,
  onChange,
  canConfigurePdfOptimize,
  canConfigurePdfa,
}: Readonly<SectionProps & { canConfigurePdfOptimize?: boolean; canConfigurePdfa?: boolean }>) {
  const t = useTranslations('options.document');
  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
      {canConfigurePdfOptimize && (
        <div>
          <label htmlFor="opt-pdf-optimize" className={LABEL_CLASS}>{t('pdfOptimize')}</label>
          <select
            id="opt-pdf-optimize"
            value={options.optimize?.profile ?? ''}
            onChange={(e) =>
              onChange({
                ...options,
                optimize: e.target.value ? { profile: e.target.value as 'web' | 'print' | 'archive' | 'max' } : undefined,
              })
            }
            className={SELECT_CLASS}
          >
            <option value="">{t('pdfOptimizeAuto')}</option>
            <option value="web">{t('pdfOptimizeProfiles.web')}</option>
            <option value="print">{t('pdfOptimizeProfiles.print')}</option>
            <option value="archive">{t('pdfOptimizeProfiles.archive')}</option>
            <option value="max">{t('pdfOptimizeProfiles.max')}</option>
          </select>
        </div>
      )}
      {canConfigurePdfa && (
        <div>
          <label htmlFor="opt-pdf-pdfa" className={LABEL_CLASS}>{t('pdfa')}</label>
          <select
            id="opt-pdf-pdfa"
            value={options.pdfa?.conformance ?? 'pdfa-2b'}
            onChange={(e) =>
              onChange({
                ...options,
                pdfa: { conformance: e.target.value as 'pdfa-1b' | 'pdfa-2b' | 'pdfa-3b' },
              })
            }
            className={SELECT_CLASS}
          >
            <option value="pdfa-1b">{t('pdfaProfiles.pdfa-1b')}</option>
            <option value="pdfa-2b">{t('pdfaProfiles.pdfa-2b')}</option>
            <option value="pdfa-3b">{t('pdfaProfiles.pdfa-3b')}</option>
          </select>
        </div>
      )}
    </div>
  );
}

export function DocumentOptionsSection({
  options,
  onChange,
  canSelectPages,
  canConfigureLayout,
  canSelectHtmlPdfEngine = false,
  canConfigureOcr,
  ocrAlwaysEnabled = false,
  canConfigureOcrPdfOptions = false,
  canConfigurePdfOptimize,
  canConfigurePdfa,
}: Readonly<DocumentOptionsSectionProps>) {
  const t = useTranslations('options.document');
  return (
    <section className="space-y-4">
      <h3 className={SECTION_HEADING_CLASS}>{t('heading')}</h3>
      {(canSelectPages || canConfigureLayout) && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          {canSelectPages && (
            <div>
              <label htmlFor="opt-doc-pages" className={LABEL_CLASS}>{t('pages')}</label>
              <input
                id="opt-doc-pages"
                type="text"
                value={options.pages || ''}
                onChange={(e) => onChange({ ...options, pages: e.target.value || undefined })}
                placeholder={t('pagesPlaceholder')}
                className={INPUT_CLASS}
              />
            </div>
          )}
          {canConfigureLayout && (
            <div>
              <label htmlFor="opt-doc-orientation" className={LABEL_CLASS}>{t('orientation')}</label>
              <select
                id="opt-doc-orientation"
                value={options.orientation ?? ''}
                onChange={(e) =>
                  onChange({
                    ...options,
                    orientation: e.target.value ? (e.target.value as 'portrait' | 'landscape') : undefined,
                  })
                }
                className={SELECT_CLASS}
              >
                <option value="">{t('orientationAuto')}</option>
                <option value="portrait">{t('portrait')}</option>
                <option value="landscape">{t('landscape')}</option>
              </select>
            </div>
          )}
        </div>
      )}
      {canSelectHtmlPdfEngine && (
        <div>
          <label htmlFor="opt-doc-engine" className={LABEL_CLASS}>{t('engine')}</label>
          <select
            id="opt-doc-engine"
            aria-describedby="opt-doc-engine-help"
            value={options.engine ?? ''}
            onChange={(e) =>
              onChange({
                ...options,
                engine: e.target.value ? (e.target.value as 'libreoffice' | 'chrome') : undefined,
              })
            }
            className={SELECT_CLASS}
          >
            <option value="">{t('engineDefault')}</option>
            <option value="libreoffice">{t('engineLibreoffice')}</option>
            <option value="chrome">{t('engineChrome')}</option>
          </select>
          <p id="opt-doc-engine-help" className={HELP_TEXT_CLASS}>{t('engineHelp')}</p>
        </div>
      )}
      {(canConfigurePdfOptimize || canConfigurePdfa) && (
        <PdfOptimizeAndPdfaFields
          options={options}
          onChange={onChange}
          canConfigurePdfOptimize={canConfigurePdfOptimize}
          canConfigurePdfa={canConfigurePdfa}
        />
      )}
      {canConfigureOcr && (
        <OcrOptionsFields
          options={options}
          onChange={onChange}
          ocrAlwaysEnabled={ocrAlwaysEnabled}
          canConfigureOcrPdfOptions={canConfigureOcrPdfOptions}
        />
      )}
    </section>
  );
}

export interface PasswordOptionsSectionProps extends SectionProps {
  mode: PasswordMode;
  sourceFormat?: string;
  targetFormat: string;
}

type PasswordTranslator = ReturnType<typeof useTranslations<'options.password'>>;

function describePasswordSection(t: PasswordTranslator, mode: PasswordMode, sourceFormat: string, targetFormat: string) {
  const tgt = targetFormat.toUpperCase();
  const isZip = targetFormat.toLowerCase() === 'zip';
  const maxLength = isZip ? 99 : 256;
  const zipConstraint = isZip ? ` ${t('zipConstraint')}` : '';
  if (mode === 'archive-encrypt') {
    return {
      heading: t('encrypt.heading'),
      label: t('encrypt.label', { tgt }),
      helper: `${t('encrypt.helper')}${zipConstraint}`,
      maxLength,
    };
  }
  if (mode === 'archive-reencrypt') {
    const src = sourceFormat ? sourceFormat.toUpperCase() : t('reencrypt.sourceFallback');
    return {
      heading: t('reencrypt.heading'),
      label: t('reencrypt.label', { src, tgt }),
      helper: `${t('reencrypt.helper', { src, tgt })}${zipConstraint}`,
      maxLength,
    };
  }
  return {
    heading: t('decrypt.heading'),
    label: t('decrypt.label'),
    helper: t('decrypt.helper'),
    maxLength,
  };
}

export function PasswordOptionsSection({
  options,
  onChange,
  mode,
  sourceFormat = '',
  targetFormat,
}: Readonly<PasswordOptionsSectionProps>) {
  const t = useTranslations('options.password');
  const copy = describePasswordSection(t, mode, sourceFormat, targetFormat);
  const effectiveSource = sourceFormat || (mode === 'pdf-decrypt' ? 'pdf' : '');
  const passwordProblem = getPasswordValidationError(effectiveSource, targetFormat, options.password);
  const passwordError = passwordProblem ? t(`errors.${passwordProblem}`) : null;
  const hasInvalidPassword = passwordError !== null;
  return (
    <section className="space-y-2">
      <h3 className={SECTION_HEADING_CLASS}>{copy.heading}</h3>
      <div>
        <label htmlFor="opt-doc-password" className={LABEL_CLASS}>{copy.label}</label>
        <input
          id="opt-doc-password"
          type="password"
          autoComplete="off"
          maxLength={copy.maxLength}
          aria-invalid={hasInvalidPassword || undefined}
          aria-describedby={hasInvalidPassword ? 'opt-doc-password-error' : 'opt-doc-password-help'}
          value={options.password || ''}
          onChange={(e) => onChange({ ...options, password: e.target.value || undefined })}
          placeholder={t('placeholder')}
          className={INPUT_CLASS}
        />
        {passwordError && (
          <p id="opt-doc-password-error" role="alert" className="mt-1.5 text-xs font-medium leading-relaxed text-danger">
            {passwordError}
          </p>
        )}
        <p id="opt-doc-password-help" className={HELP_TEXT_CLASS}>{copy.helper}</p>
      </div>
    </section>
  );
}

export interface DataOptionsSectionProps extends SectionProps {
  canConfigureDelimiter: boolean;
  canConfigureSheetIndex: boolean;
}

export function DataOptionsSection({
  options, onChange, canConfigureDelimiter, canConfigureSheetIndex,
}: Readonly<DataOptionsSectionProps>) {
  const t = useTranslations('options.data');
  return (
    <section className="space-y-4">
      <h3 className={SECTION_HEADING_CLASS}>{t('heading')}</h3>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        {canConfigureDelimiter && (
          <div>
            <label htmlFor="opt-data-delimiter" className={LABEL_CLASS}>{t('delimiter')}</label>
            <select
              id="opt-data-delimiter"
              value={options.delimiter ?? ''}
              onChange={(e) => onChange({ ...options, delimiter: e.target.value || undefined })}
              className={SELECT_CLASS}
            >
              <option value="">{t('delimiterAuto')}</option>
              {DELIMITER_CHOICES.map((d) => <option key={d.value} value={d.value}>{t(`delimiters.${d.key}`)}</option>)}
            </select>
          </div>
        )}
        {canConfigureSheetIndex && (
          <div>
            <label htmlFor="opt-data-sheet-index" className={LABEL_CLASS}>{t('sheetIndex')}</label>
            <input
              id="opt-data-sheet-index" type="number" min={0} value={options.sheetIndex ?? ''}
              onChange={(e) => {
                const nextIndex = parseOptionalNonNegativeInt(e.target.value);
                onChange({
                  ...options,
                  sheetIndex: nextIndex,
                  sheetMode: nextIndex === undefined ? undefined : 'index',
                });
              }}
              placeholder={t('sheetIndexPlaceholder')} className={INPUT_CLASS}
            />
          </div>
        )}
      </div>
    </section>
  );
}

export function ArchiveOptionsSection({ options, onChange }: Readonly<SectionProps>) {
  const t = useTranslations('options.archive');
  const level = options.compressionLevel ?? 6;
  return (
    <section className="space-y-3">
      <h3 className={SECTION_HEADING_CLASS}>{t('heading')}</h3>
      <div>
        <div className="flex items-center justify-between mb-1.5">
          <label htmlFor="opt-archive-compression" className={INLINE_LABEL_CLASS}>
            {t('level')}
          </label>
          <span className={SLIDER_VALUE_CLASS}>{t('levelValue', { level })}</span>
        </div>
        <input id="opt-archive-compression" type="range" min={0} max={9} step={1} value={level} onChange={(e) => onChange({ ...options, compressionLevel: Number(e.target.value) })} className={RANGE_CLASS} style={rangeFill(level, 0, 9)} />
      </div>
    </section>
  );
}
