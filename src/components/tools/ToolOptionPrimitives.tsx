'use client';

import React from 'react';
import type { useTranslations } from '#intl';
import type { WebTool, WebToolOptions } from '@/lib/tools/tool-names';
import {
  HELP_TEXT_CLASS,
  INPUT_CLASS,
  LABEL_CLASS,
  SECTION_HEADING_CLASS,
} from '../workbench/options/section-primitives';

export type OptionsTranslator = ReturnType<typeof useTranslations<'tools.options'>>;

export const CHECKBOX_ROW_CLASS = 'flex items-center gap-3 min-h-[44px] text-sm font-normal text-ink cursor-pointer';

/** PDF tools whose backend option parsers accept top-level `password` and `confirmEditRights`. */
export const PDF_ACCESS_TOOLS: ReadonlySet<WebTool> = new Set<WebTool>([
  'split',
  'rotate',
  'protect',
  'watermark',
  'extract-pages',
  'delete-pages',
  'reorder-pages',
  'sign-pdf',
  'redact-pdf',
  'edit-metadata',
  'page-numbers',
  'repair-pdf',
  'linearize-pdf',
  'flatten-pdf',
  'crop-pdf',
  'nup-pdf',
]);

export function parseOptionalNumberInput(raw: string): number | undefined {
  if (raw.trim() === '') return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function clampOptionalInt(raw: string, min: number, max: number): number | undefined {
  const trimmed = raw.trim();
  if (trimmed === '') return undefined;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed)) return undefined;
  return Math.min(max, Math.max(min, parsed));
}

export function clampOptionalFloat(raw: string, min: number, max: number): number | undefined {
  const trimmed = raw.trim();
  if (trimmed === '') return undefined;
  const parsed = Number.parseFloat(trimmed);
  if (!Number.isFinite(parsed)) return undefined;
  return Math.min(max, Math.max(min, parsed));
}

function normalizeColorPickerHex(value: string | undefined, fallback: string): string {
  if (!value) return fallback;
  const trimmed = value.trim();
  if (/^#[0-9a-f]{6}$/i.test(trimmed)) return trimmed.toLowerCase();
  if (/^#[0-9a-f]{3}$/i.test(trimmed)) {
    const [, r, g, b] = trimmed;
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }
  return fallback;
}

export interface ColorFieldProps {
  id: string;
  label: string;
  pickerAriaLabel: string;
  value: string | undefined;
  defaultHex: string;
  placeholder?: string;
  onChange: (next: string | undefined) => void;
}

export function ColorField({
  id,
  label,
  pickerAriaLabel,
  value,
  defaultHex,
  placeholder,
  onChange,
}: Readonly<ColorFieldProps>) {
  const pickerHex = normalizeColorPickerHex(value, defaultHex);
  return (
    <div>
      <label htmlFor={id} className={LABEL_CLASS}>
        {label}
      </label>
      <div className="flex items-center gap-2">
        <input
          type="color"
          aria-label={pickerAriaLabel}
          value={pickerHex}
          onChange={(event) => onChange(event.target.value)}
          className="h-[44px] w-11 shrink-0 rounded-xs border border-rule-strong bg-surface p-1 cursor-pointer"
        />
        <input
          id={id}
          type="text"
          autoComplete="off"
          maxLength={32}
          value={value ?? ''}
          placeholder={placeholder ?? defaultHex}
          onChange={(event) => onChange(event.target.value.trim() || undefined)}
          className={INPUT_CLASS}
        />
      </div>
    </div>
  );
}

export function PdfAccessSection({
  options,
  onChange,
  t,
}: Readonly<{
  options: WebToolOptions;
  onChange: (next: WebToolOptions) => void;
  t: OptionsTranslator;
}>) {
  return (
    <section className="space-y-3">
      <h3 className={SECTION_HEADING_CLASS}>{t('pdfAccess.heading')}</h3>
      <div>
        <label htmlFor="tool-pdf-password" className={LABEL_CLASS}>
          {t('pdfAccess.passwordLabel')}
        </label>
        <input
          id="tool-pdf-password"
          type="password"
          autoComplete="off"
          maxLength={256}
          value={options.password ?? ''}
          placeholder={t('pdfAccess.passwordHint')}
          onChange={(event) => onChange({ ...options, password: event.target.value || undefined })}
          className={INPUT_CLASS}
        />
        <p className={HELP_TEXT_CLASS}>{t('pdfAccess.help')}</p>
      </div>
      <label className={CHECKBOX_ROW_CLASS}>
        <input
          id="tool-pdf-confirm-rights"
          type="checkbox"
          checked={options.confirmEditRights === true}
          onChange={(event) =>
            onChange({ ...options, confirmEditRights: event.target.checked ? true : undefined })
          }
          className="size-4 accent-accent cursor-pointer"
        />
        <span className="select-none">{t('pdfAccess.confirmRights')}</span>
      </label>
    </section>
  );
}
