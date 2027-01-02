'use client';

import React, { useEffect, useRef, useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { PDF_TOOL_DEFAULT_COLORS, type CropPosition, type MetadataEditsMap, type WebToolOptions } from '@/lib/tools/tool-names';
import type { PdfRedactRegion, PdfSignOptions } from '@/lib/pdf-postprocess-types';
import {
  HELP_TEXT_CLASS,
  INPUT_CLASS,
  LABEL_CLASS,
  parseOptionalNonNegativeInt,
  parseOptionalPositiveInt,
  SELECT_CLASS,
} from '../workbench/options/section-primitives';
import {
  CHECKBOX_ROW_CLASS,
  clampOptionalFloat,
  clampOptionalInt,
  ColorField,
  type OptionsTranslator,
} from './ToolOptionPrimitives';

export interface ToolSectionProps {
  options: WebToolOptions;
  onChange: (next: WebToolOptions) => void;
  t: OptionsTranslator;
}

const PICK_FILE_BTN_CLASS =
  'mt-1.5 min-h-[44px] px-3 rounded-xs border border-rule bg-sunken text-sm font-medium text-ink hover:border-rule-strong hover:bg-canvas transition-colors cursor-pointer';
const TEXTAREA_CLASS =
  'mt-1.5 w-full p-3 rounded-xs bg-canvas border border-rule-strong font-mono text-xs text-ink';

const MAX_P12_UPLOAD_BYTES = 256 * 1024;
const MAX_PEM_UPLOAD_BYTES = 128 * 1024;
const MIN_SEGMENT_SECONDS = 2;
const MAX_SEGMENT_SECONDS = 10;
const MIN_REDACT_DPI = 150;
const MAX_REDACT_DPI = 300;
const MAX_COORD = 100_000;
const MAX_CROP_SIDE = 32_767;
const DEFAULT_VISIBLE_STAMP: NonNullable<PdfSignOptions['visible']> = {
  page: 1,
  x: 36,
  y: 36,
  width: 220,
  height: 64,
};
const DEFAULT_REDACT_REGION: PdfRedactRegion = {
  page: 1,
  x: 72,
  y: 72,
  width: 180,
  height: 24,
};

const METADATA_FIELD_KEYS = [
  ['Title', 'title'],
  ['Author', 'author'],
  ['Subject', 'subject'],
  ['Keywords', 'keywords'],
  ['Creator', 'creator'],
  ['Producer', 'producer'],
  ['Artist', 'artist'],
  ['Copyright', 'copyright'],
  ['Description', 'description'],
] as const;

const CROP_POSITIONS: ReadonlyArray<CropPosition> = [
  'center',
  'north',
  'northeast',
  'east',
  'southeast',
  'south',
  'southwest',
  'west',
  'northwest',
  'entropy',
  'attention',
];

function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK = 16_384;
  let binary = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    const slice = bytes.subarray(i, i + CHUNK);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function SignVisibleStampFields({
  visible,
  onPatch,
  t,
}: Readonly<{
  visible: NonNullable<PdfSignOptions['visible']>;
  onPatch: (patch: Partial<NonNullable<PdfSignOptions['visible']>>) => void;
  t: OptionsTranslator;
}>) {
  return (
    <div className="rounded-xs border border-rule bg-sunken/40 p-3.5 space-y-3">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <label htmlFor="tool-sign-visible-page" className={LABEL_CLASS}>
            {t('sign.visiblePage')}
          </label>
          <input
            id="tool-sign-visible-page"
            type="number"
            min={1}
            max={MAX_COORD}
            step={1}
            value={visible.page ?? 1}
            onChange={(event) => onPatch({ page: clampOptionalInt(event.target.value, 1, MAX_COORD) })}
            className={INPUT_CLASS}
          />
        </div>
        <div>
          <label htmlFor="tool-sign-visible-font-size" className={LABEL_CLASS}>
            {t('sign.visibleFontSize')}
          </label>
          <input
            id="tool-sign-visible-font-size"
            type="number"
            min={4}
            max={72}
            step={1}
            placeholder="10"
            value={visible.fontSize ?? ''}
            onChange={(event) => onPatch({ fontSize: clampOptionalFloat(event.target.value, 4, 72) })}
            className={INPUT_CLASS}
          />
        </div>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <div>
          <label htmlFor="tool-sign-visible-x" className={LABEL_CLASS}>
            {t('sign.visibleX')}
          </label>
          <input
            id="tool-sign-visible-x"
            type="number"
            min={0}
            max={MAX_COORD}
            value={visible.x ?? ''}
            onChange={(event) => onPatch({ x: clampOptionalFloat(event.target.value, 0, MAX_COORD) })}
            className={INPUT_CLASS}
          />
        </div>
        <div>
          <label htmlFor="tool-sign-visible-y" className={LABEL_CLASS}>
            {t('sign.visibleY')}
          </label>
          <input
            id="tool-sign-visible-y"
            type="number"
            min={0}
            max={MAX_COORD}
            value={visible.y ?? ''}
            onChange={(event) => onPatch({ y: clampOptionalFloat(event.target.value, 0, MAX_COORD) })}
            className={INPUT_CLASS}
          />
        </div>
        <div>
          <label htmlFor="tool-sign-visible-width" className={LABEL_CLASS}>
            {t('sign.visibleWidth')}
          </label>
          <input
            id="tool-sign-visible-width"
            type="number"
            min={1}
            max={MAX_COORD}
            value={visible.width ?? ''}
            onChange={(event) => onPatch({ width: clampOptionalFloat(event.target.value, 1, MAX_COORD) })}
            className={INPUT_CLASS}
          />
        </div>
        <div>
          <label htmlFor="tool-sign-visible-height" className={LABEL_CLASS}>
            {t('sign.visibleHeight')}
          </label>
          <input
            id="tool-sign-visible-height"
            type="number"
            min={1}
            max={MAX_COORD}
            value={visible.height ?? ''}
            onChange={(event) => onPatch({ height: clampOptionalFloat(event.target.value, 1, MAX_COORD) })}
            className={INPUT_CLASS}
          />
        </div>
      </div>

      <div>
        <label htmlFor="tool-sign-visible-text" className={LABEL_CLASS}>
          {t('sign.visibleText')}
        </label>
        <input
          id="tool-sign-visible-text"
          type="text"
          maxLength={256}
          value={visible.text ?? ''}
          placeholder={t('sign.visibleTextHint')}
          onChange={(event) => onPatch({ text: event.target.value || undefined })}
          className={INPUT_CLASS}
        />
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <ColorField
          id="tool-sign-visible-border"
          label={t('sign.visibleBorderColor')}
          pickerAriaLabel={t('sign.visibleBorderColorPicker')}
          value={visible.borderColor}
          defaultHex={PDF_TOOL_DEFAULT_COLORS.signStampBorder}
          onChange={(borderColor) => onPatch({ borderColor })}
        />
        <ColorField
          id="tool-sign-visible-bg"
          label={t('sign.visibleBackgroundColor')}
          pickerAriaLabel={t('sign.visibleBackgroundColorPicker')}
          value={visible.backgroundColor}
          defaultHex={PDF_TOOL_DEFAULT_COLORS.signStampBackground}
          onChange={(backgroundColor) => onPatch({ backgroundColor })}
        />
      </div>
    </div>
  );
}

export function SignPdfSection({ options, onChange, t }: Readonly<ToolSectionProps>) {
  const sign = options.sign ?? {};
  const [credMode, setCredMode] = useState<'p12' | 'pem'>(
    sign.certificatePem || sign.privateKeyPem ? 'pem' : 'p12'
  );
  const [fileError, setFileError] = useState<string | null>(null);
  const p12InputRef = useRef<HTMLInputElement | null>(null);
  const certInputRef = useRef<HTMLInputElement | null>(null);
  const keyInputRef = useRef<HTMLInputElement | null>(null);

  const patchSign = (patch: Partial<NonNullable<WebToolOptions['sign']>>) =>
    onChange({ ...options, sign: { ...sign, ...patch } });

  const switchMode = (next: 'p12' | 'pem') => {
    setFileError(null);
    setCredMode(next);
    if (next === 'p12') {
      patchSign({ certificatePem: undefined, privateKeyPem: undefined });
    } else {
      patchSign({ p12Base64: undefined });
    }
  };

  const handleP12Upload = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    setFileError(null);
    if (!file) return;
    if (file.size > MAX_P12_UPLOAD_BYTES) {
      setFileError(t('sign.fileTooLarge'));
      return;
    }
    void file.arrayBuffer().then((buf) => {
      patchSign({ p12Base64: bytesToBase64(new Uint8Array(buf)), certificatePem: undefined, privateKeyPem: undefined });
    });
  };

  const handlePemFile = (field: 'certificatePem' | 'privateKeyPem') => (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    setFileError(null);
    if (!file) return;
    if (file.size > MAX_PEM_UPLOAD_BYTES) {
      setFileError(t('sign.fileTooLarge'));
      return;
    }
    void file.text().then((text) => {
      patchSign({ [field]: text, p12Base64: undefined });
    });
  };

  return (
    <section className="space-y-4">
      <p className="text-xs text-ink-2 bg-sunken border border-rule rounded-xs px-3 py-2">
        {t('sign.privacyNotice')}
      </p>

      <fieldset className="space-y-1">
        <legend className={LABEL_CLASS}>{t('sign.credentialType')}</legend>
        <div className="flex flex-wrap gap-4">
          <label className={CHECKBOX_ROW_CLASS}>
            <input
              type="radio"
              name="sign-cred-mode"
              checked={credMode === 'p12'}
              onChange={() => switchMode('p12')}
              className="size-4 accent-accent cursor-pointer"
            />
            <span>{t('sign.modeP12')}</span>
          </label>
          <label className={CHECKBOX_ROW_CLASS}>
            <input
              type="radio"
              name="sign-cred-mode"
              checked={credMode === 'pem'}
              onChange={() => switchMode('pem')}
              className="size-4 accent-accent cursor-pointer"
            />
            <span>{t('sign.modePem')}</span>
          </label>
        </div>
      </fieldset>

      {credMode === 'p12' ? (
        <div>
          <label htmlFor="tool-sign-p12" className={LABEL_CLASS}>
            {t('sign.p12File')}
          </label>
          <input
            ref={p12InputRef}
            id="tool-sign-p12"
            type="file"
            tabIndex={-1}
            accept=".p12,.pfx,application/x-pkcs12"
            onChange={handleP12Upload}
            className="sr-only"
          />
          <div>
            <button
              type="button"
              onClick={() => p12InputRef.current?.click()}
              className={PICK_FILE_BTN_CLASS}
            >
              {t('sign.p12FilePick')}
            </button>
          </div>
          {sign.p12Base64 && (
            <p className="mt-1 text-xs text-success">{t('sign.p12Loaded')}</p>
          )}
        </div>
      ) : (
        <div className="space-y-3">
          <div>
            <label htmlFor="tool-sign-cert" className={LABEL_CLASS}>
              {t('sign.certificatePem')}
            </label>
            <input
              ref={certInputRef}
              type="file"
              tabIndex={-1}
              accept=".pem,.crt,.cer"
              aria-label={t('sign.certificateFileLabel')}
              onChange={handlePemFile('certificatePem')}
              className="sr-only"
            />
            <div>
              <button
                type="button"
                onClick={() => certInputRef.current?.click()}
                className={PICK_FILE_BTN_CLASS}
              >
                {t('sign.certificateFileLabel')}
              </button>
            </div>
            <textarea
              id="tool-sign-cert"
              rows={3}
              value={sign.certificatePem ?? ''}
              placeholder={t('sign.certificatePlaceholder')}
              onChange={(event) => patchSign({ certificatePem: event.target.value || undefined })}
              className={TEXTAREA_CLASS}
            />
          </div>
          <div>
            <label htmlFor="tool-sign-key" className={LABEL_CLASS}>
              {t('sign.privateKeyPem')}
            </label>
            <input
              ref={keyInputRef}
              type="file"
              tabIndex={-1}
              accept=".pem,.key"
              aria-label={t('sign.privateKeyFileLabel')}
              onChange={handlePemFile('privateKeyPem')}
              className="sr-only"
            />
            <div>
              <button
                type="button"
                onClick={() => keyInputRef.current?.click()}
                className={PICK_FILE_BTN_CLASS}
              >
                {t('sign.privateKeyFileLabel')}
              </button>
            </div>
            <textarea
              id="tool-sign-key"
              rows={3}
              value={sign.privateKeyPem ?? ''}
              placeholder={t('sign.privateKeyPlaceholder')}
              onChange={(event) => patchSign({ privateKeyPem: event.target.value || undefined })}
              className={TEXTAREA_CLASS}
            />
          </div>
        </div>
      )}

      {fileError && (
        <p role="alert" className="text-xs text-danger">
          {fileError}
        </p>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label htmlFor="tool-sign-passphrase" className={LABEL_CLASS}>
            {t('sign.passphrase')}
          </label>
          <input
            id="tool-sign-passphrase"
            type="password"
            autoComplete="off"
            value={sign.passphrase ?? ''}
            onChange={(event) => patchSign({ passphrase: event.target.value || undefined })}
            className={INPUT_CLASS}
          />
        </div>
        <div>
          <label htmlFor="tool-sign-subfilter" className={LABEL_CLASS}>
            {t('sign.subFilter')}
          </label>
          <select
            id="tool-sign-subfilter"
            value={sign.subFilter ?? 'adbe.pkcs7.detached'}
            onChange={(event) =>
              patchSign({ subFilter: event.target.value as 'adbe.pkcs7.detached' | 'ETSI.CAdES.detached' })
            }
            className={SELECT_CLASS}
          >
            <option value="adbe.pkcs7.detached">{t('sign.subFilters.pkcs7')}</option>
            <option value="ETSI.CAdES.detached">{t('sign.subFilters.pades')}</option>
          </select>
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label htmlFor="tool-sign-digest" className={LABEL_CLASS}>
            {t('sign.digest')}
          </label>
          <select
            id="tool-sign-digest"
            value={sign.digestAlgorithm ?? 'sha256'}
            onChange={(event) =>
              patchSign({ digestAlgorithm: event.target.value as 'sha256' | 'sha384' | 'sha512' })
            }
            className={SELECT_CLASS}
          >
            <option value="sha256">{t('sign.digests.sha256')}</option>
            <option value="sha384">{t('sign.digests.sha384')}</option>
            <option value="sha512">{t('sign.digests.sha512')}</option>
          </select>
        </div>
        <div>
          <label htmlFor="tool-sign-name" className={LABEL_CLASS}>
            {t('sign.name')}
          </label>
          <input
            id="tool-sign-name"
            type="text"
            maxLength={256}
            value={sign.name ?? ''}
            onChange={(event) => patchSign({ name: event.target.value || undefined })}
            className={INPUT_CLASS}
          />
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label htmlFor="tool-sign-contact" className={LABEL_CLASS}>
            {t('sign.contactInfo')}
          </label>
          <input
            id="tool-sign-contact"
            type="text"
            maxLength={256}
            value={sign.contactInfo ?? ''}
            onChange={(event) => patchSign({ contactInfo: event.target.value || undefined })}
            className={INPUT_CLASS}
          />
        </div>
        <div>
          <label htmlFor="tool-sign-reason" className={LABEL_CLASS}>
            {t('sign.reason')}
          </label>
          <input
            id="tool-sign-reason"
            type="text"
            maxLength={256}
            value={sign.reason ?? ''}
            onChange={(event) => patchSign({ reason: event.target.value || undefined })}
            className={INPUT_CLASS}
          />
        </div>
      </div>

      <div>
        <label htmlFor="tool-sign-location" className={LABEL_CLASS}>
          {t('sign.location')}
        </label>
        <input
          id="tool-sign-location"
          type="text"
          maxLength={256}
          value={sign.location ?? ''}
          onChange={(event) => patchSign({ location: event.target.value || undefined })}
          className={INPUT_CLASS}
        />
      </div>

      <div className="space-y-3">
        <label className={CHECKBOX_ROW_CLASS}>
          <input
            id="tool-sign-visible-enabled"
            type="checkbox"
            checked={Boolean(sign.visible)}
            onChange={(event) =>
              patchSign({ visible: event.target.checked ? { ...DEFAULT_VISIBLE_STAMP } : undefined })
            }
            className="size-4 accent-accent cursor-pointer"
          />
          <span className="select-none">{t('sign.visibleToggle')}</span>
        </label>
        {sign.visible && (
          <SignVisibleStampFields
            visible={sign.visible}
            onPatch={(patch) => patchSign({ visible: { ...sign.visible, ...patch } })}
            t={t}
          />
        )}
      </div>
    </section>
  );
}

function RedactRegionsEditor({
  regions,
  onChange,
  t,
}: Readonly<{
  regions: readonly PdfRedactRegion[];
  onChange: (next: PdfRedactRegion[] | undefined) => void;
  t: OptionsTranslator;
}>) {
  const addRegion = () => onChange([...regions, { ...DEFAULT_REDACT_REGION }]);
  const removeRegion = (idx: number) => {
    const next = regions.filter((_, index) => index !== idx);
    onChange(next.length > 0 ? next : undefined);
  };
  const updateField = (idx: number, field: keyof PdfRedactRegion, raw: string) => {
    const min = field === 'page' || field === 'width' || field === 'height' ? 1 : 0;
    const parsed = field === 'page' ? clampOptionalInt(raw, min, MAX_COORD) : clampOptionalFloat(raw, min, MAX_COORD);
    if (parsed === undefined) return;
    const next = regions.map((item, index) => (index === idx ? { ...item, [field]: parsed } : item));
    onChange(next);
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm font-medium text-ink">{t('redact.regions')}</span>
        <button
          type="button"
          onClick={addRegion}
          className="inline-flex items-center gap-1.5 min-h-[44px] px-3 rounded-xs border border-rule bg-sunken text-sm font-medium text-ink hover:border-rule-strong hover:bg-canvas transition-colors cursor-pointer"
        >
          <Plus aria-hidden="true" className="size-4" />
          <span>{t('redact.addRegion')}</span>
        </button>
      </div>
      <p className={HELP_TEXT_CLASS}>{t('redact.regionsHelp')}</p>
      {regions.length > 0 && (
        <ul className="space-y-3">
          {regions.map((region, idx) => (
            <li key={`region-${idx}`} className="rounded-xs border border-rule bg-sunken/40 p-3 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-ink-2">
                  {t('redact.regionRow', { index: idx + 1 })}
                </span>
                <button
                  type="button"
                  aria-label={t('redact.removeRegion', { index: idx + 1 })}
                  onClick={() => removeRegion(idx)}
                  className="inline-flex items-center justify-center min-w-[44px] min-h-[44px] rounded-xs border border-rule text-ink-3 hover:text-danger hover:border-danger transition-colors cursor-pointer"
                >
                  <Trash2 aria-hidden="true" className="size-4" />
                </button>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5">
                <div>
                  <label htmlFor={`tool-redact-region-${idx}-page`} className={LABEL_CLASS}>
                    {t('redact.regionPage')}
                  </label>
                  <input
                    id={`tool-redact-region-${idx}-page`}
                    type="number"
                    min={1}
                    max={MAX_COORD}
                    step={1}
                    value={region.page}
                    onChange={(event) => updateField(idx, 'page', event.target.value)}
                    className={INPUT_CLASS}
                  />
                </div>
                <div>
                  <label htmlFor={`tool-redact-region-${idx}-x`} className={LABEL_CLASS}>
                    {t('redact.regionX')}
                  </label>
                  <input
                    id={`tool-redact-region-${idx}-x`}
                    type="number"
                    min={0}
                    max={MAX_COORD}
                    value={region.x}
                    onChange={(event) => updateField(idx, 'x', event.target.value)}
                    className={INPUT_CLASS}
                  />
                </div>
                <div>
                  <label htmlFor={`tool-redact-region-${idx}-y`} className={LABEL_CLASS}>
                    {t('redact.regionY')}
                  </label>
                  <input
                    id={`tool-redact-region-${idx}-y`}
                    type="number"
                    min={0}
                    max={MAX_COORD}
                    value={region.y}
                    onChange={(event) => updateField(idx, 'y', event.target.value)}
                    className={INPUT_CLASS}
                  />
                </div>
                <div>
                  <label htmlFor={`tool-redact-region-${idx}-w`} className={LABEL_CLASS}>
                    {t('redact.regionWidth')}
                  </label>
                  <input
                    id={`tool-redact-region-${idx}-w`}
                    type="number"
                    min={1}
                    max={MAX_COORD}
                    value={region.width}
                    onChange={(event) => updateField(idx, 'width', event.target.value)}
                    className={INPUT_CLASS}
                  />
                </div>
                <div className="col-span-2 sm:col-span-1">
                  <label htmlFor={`tool-redact-region-${idx}-h`} className={LABEL_CLASS}>
                    {t('redact.regionHeight')}
                  </label>
                  <input
                    id={`tool-redact-region-${idx}-h`}
                    type="number"
                    min={1}
                    max={MAX_COORD}
                    value={region.height}
                    onChange={(event) => updateField(idx, 'height', event.target.value)}
                    className={INPUT_CLASS}
                  />
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function RedactPdfSection({ options, onChange, t }: Readonly<ToolSectionProps>) {
  const redact = options.redact ?? {};
  const [dpiText, setDpiText] = useState(() => (redact.dpi !== undefined ? String(redact.dpi) : ''));

  useEffect(() => {
    setDpiText(redact.dpi !== undefined ? String(redact.dpi) : '');
  }, [redact.dpi]);

  const patchRedact = (patch: Partial<NonNullable<WebToolOptions['redact']>>) =>
    onChange({ ...options, redact: { ...redact, ...patch } });

  const patternsText = (redact.patterns ?? []).join('\n');
  const isStreamOnly = redact.mode === 'stream';

  return (
    <section className="space-y-4">
      <div>
        <label htmlFor="tool-redact-preset" className={LABEL_CLASS}>
          {t('redact.preset')}
        </label>
        <select
          id="tool-redact-preset"
          value={redact.preset ?? ''}
          onChange={(event) =>
            patchRedact({
              preset: event.target.value ? (event.target.value as 'pii' | 'strict') : undefined,
            })
          }
          className={SELECT_CLASS}
        >
          <option value="">{t('redact.presetNone')}</option>
          <option value="pii">{t('redact.presetPii')}</option>
          <option value="strict">{t('redact.presetStrict')}</option>
        </select>
      </div>

      <div>
        <label htmlFor="tool-redact-patterns" className={LABEL_CLASS}>
          {t('redact.patterns')}
        </label>
        <textarea
          id="tool-redact-patterns"
          rows={3}
          value={patternsText}
          placeholder={t('redact.patternsHint')}
          onChange={(event) => {
            const list = event.target.value
              .split(/\r?\n/)
              .map((item) => item.trim())
              .filter(Boolean);
            patchRedact({ patterns: list.length > 0 ? list : undefined });
          }}
          className={TEXTAREA_CLASS}
        />
        <p className={HELP_TEXT_CLASS}>{t('redact.patternsHelp')}</p>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label htmlFor="tool-redact-pages" className={LABEL_CLASS}>
            {t('redact.pages')}
          </label>
          <input
            id="tool-redact-pages"
            type="text"
            value={redact.pages ?? ''}
            placeholder="1-3,5"
            onChange={(event) => patchRedact({ pages: event.target.value.trim() || undefined })}
            className={INPUT_CLASS}
          />
        </div>
        <div>
          <label htmlFor="tool-redact-overlay" className={LABEL_CLASS}>
            {t('redact.overlayText')}
          </label>
          <input
            id="tool-redact-overlay"
            type="text"
            maxLength={64}
            value={redact.overlayText ?? ''}
            placeholder={t('redact.overlayPlaceholder')}
            onChange={(event) => patchRedact({ overlayText: event.target.value || undefined })}
            className={INPUT_CLASS}
          />
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label htmlFor="tool-redact-mode" className={LABEL_CLASS}>
            {t('redact.mode')}
          </label>
          <select
            id="tool-redact-mode"
            value={redact.mode ?? 'auto'}
            onChange={(event) => {
              const mode = event.target.value as 'auto' | 'stream' | 'rasterize';
              patchRedact({
                mode,
                ...(mode === 'stream' ? { dpi: undefined } : {}),
              });
            }}
            className={SELECT_CLASS}
          >
            <option value="auto">{t('redact.modes.auto')}</option>
            <option value="stream">{t('redact.modes.stream')}</option>
            <option value="rasterize">{t('redact.modes.rasterize')}</option>
          </select>
        </div>
        <div>
          <label htmlFor="tool-redact-dpi" className={LABEL_CLASS}>
            {t('redact.dpi')}
          </label>
          <input
            id="tool-redact-dpi"
            type="number"
            min={MIN_REDACT_DPI}
            max={MAX_REDACT_DPI}
            step={10}
            disabled={isStreamOnly}
            placeholder="200"
            value={isStreamOnly ? '' : dpiText}
            onChange={(event) => {
              const raw = event.target.value;
              setDpiText(raw);
              patchRedact({ dpi: clampOptionalInt(raw, MIN_REDACT_DPI, MAX_REDACT_DPI) });
            }}
            onBlur={() => {
              const clamped = clampOptionalInt(dpiText, MIN_REDACT_DPI, MAX_REDACT_DPI);
              setDpiText(clamped !== undefined ? String(clamped) : '');
            }}
            className={`${INPUT_CLASS} disabled:opacity-50`}
          />
        </div>
      </div>

      <ColorField
        id="tool-redact-color"
        label={t('redact.color')}
        pickerAriaLabel={t('redact.colorPicker')}
        value={redact.color}
        defaultHex={PDF_TOOL_DEFAULT_COLORS.redactFill}
        onChange={(color) => patchRedact({ color })}
      />

      <RedactRegionsEditor
        regions={redact.regions ?? []}
        onChange={(regions) => patchRedact({ regions })}
        t={t}
      />

      <div className="space-y-1">
        <label className={CHECKBOX_ROW_CLASS}>
          <input
            type="checkbox"
            checked={Boolean(redact.caseSensitive)}
            onChange={(event) => patchRedact({ caseSensitive: event.target.checked })}
            className="size-4 accent-accent cursor-pointer"
          />
          <span>{t('redact.caseSensitive')}</span>
        </label>
        <label className={CHECKBOX_ROW_CLASS}>
          <input
            type="checkbox"
            checked={redact.stripMetadata !== false}
            onChange={(event) => patchRedact({ stripMetadata: event.target.checked })}
            className="size-4 accent-accent cursor-pointer"
          />
          <span>{t('redact.stripMetadata')}</span>
        </label>
      </div>
    </section>
  );
}

export function EditMetadataSection({ options, onChange, t }: Readonly<ToolSectionProps>) {
  const currentSet: MetadataEditsMap = options.metadata?.set ?? {};

  const commitSet = (nextSet: MetadataEditsMap) => {
    onChange({
      ...options,
      metadata: { ...options.metadata, set: Object.keys(nextSet).length > 0 ? nextSet : undefined },
    });
  };

  const updateField = (field: string, value: string) => {
    const nextSet: MetadataEditsMap = { ...currentSet };
    if (value.trim() === '') {
      delete nextSet[field];
    } else {
      nextSet[field] = value;
    }
    commitSet(nextSet);
  };

  const toggleClearField = (field: string, clear: boolean) => {
    const nextSet: MetadataEditsMap = { ...currentSet };
    if (clear) {
      nextSet[field] = null;
    } else {
      delete nextSet[field];
    }
    commitSet(nextSet);
  };

  return (
    <section className="space-y-3">
      <p className={HELP_TEXT_CLASS}>{t('metadata.help')}</p>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
        {METADATA_FIELD_KEYS.map(([apiKey, msgKey]) => {
          const isCleared = currentSet[apiKey] === null;
          const fieldValue = typeof currentSet[apiKey] === 'string' ? currentSet[apiKey] : '';
          return (
            <div key={apiKey} className={apiKey === 'Description' ? 'sm:col-span-2' : undefined}>
              <div className="flex items-center justify-between gap-2 mb-1.5">
                <label htmlFor={`tool-meta-${msgKey}`} className="text-sm font-medium leading-snug text-ink">
                  {t(`metadata.fields.${msgKey}`)}
                </label>
                <label className="inline-flex items-center gap-1.5 min-h-[28px] text-xs font-medium text-ink-2 cursor-pointer select-none shrink-0">
                  <input
                    id={`tool-meta-clear-${msgKey}`}
                    type="checkbox"
                    checked={isCleared}
                    onChange={(event) => toggleClearField(apiKey, event.target.checked)}
                    className="size-4 accent-accent cursor-pointer"
                  />
                  <span>{t('metadata.removeField')}</span>
                </label>
              </div>
              <input
                id={`tool-meta-${msgKey}`}
                type="text"
                disabled={isCleared}
                value={isCleared ? '' : fieldValue}
                placeholder={isCleared ? t('metadata.willRemove') : undefined}
                onChange={(event) => updateField(apiKey, event.target.value)}
                className={`${INPUT_CLASS} disabled:opacity-60`}
              />
            </div>
          );
        })}
      </div>
    </section>
  );
}

export function CreateThumbnailSection({ options, onChange, t }: Readonly<ToolSectionProps>) {
  const thumb = options.thumbnail ?? {};
  const patchThumb = (patch: Partial<NonNullable<WebToolOptions['thumbnail']>>) =>
    onChange({ ...options, thumbnail: { ...thumb, ...patch } });

  return (
    <section className="space-y-4">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label htmlFor="tool-thumb-format" className={LABEL_CLASS}>
            {t('thumbnail.format')}
          </label>
          <select
            id="tool-thumb-format"
            value={thumb.format ?? 'png'}
            onChange={(event) => patchThumb({ format: event.target.value as 'png' | 'jpg' | 'webp' })}
            className={SELECT_CLASS}
          >
            <option value="png">{t('thumbnail.formats.png')}</option>
            <option value="jpg">{t('thumbnail.formats.jpg')}</option>
            <option value="webp">{t('thumbnail.formats.webp')}</option>
          </select>
        </div>
        <div>
          <label htmlFor="tool-thumb-fit" className={LABEL_CLASS}>
            {t('thumbnail.fit')}
          </label>
          <select
            id="tool-thumb-fit"
            value={thumb.fit ?? 'inside'}
            onChange={(event) =>
              patchThumb({ fit: event.target.value as NonNullable<WebToolOptions['thumbnail']>['fit'] })
            }
            className={SELECT_CLASS}
          >
            <option value="inside">{t('thumbnail.fits.inside')}</option>
            <option value="cover">{t('thumbnail.fits.cover')}</option>
            <option value="contain">{t('thumbnail.fits.contain')}</option>
            <option value="fill">{t('thumbnail.fits.fill')}</option>
            <option value="outside">{t('thumbnail.fits.outside')}</option>
          </select>
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label htmlFor="tool-thumb-width" className={LABEL_CLASS}>
            {t('thumbnail.width')}
          </label>
          <input
            id="tool-thumb-width"
            type="number"
            min={16}
            max={4096}
            value={thumb.width ?? 320}
            onChange={(event) =>
              patchThumb({ width: event.target.value ? Number(event.target.value) : undefined })
            }
            className={INPUT_CLASS}
          />
        </div>
        <div>
          <label htmlFor="tool-thumb-height" className={LABEL_CLASS}>
            {t('thumbnail.height')}
          </label>
          <input
            id="tool-thumb-height"
            type="number"
            min={16}
            max={4096}
            value={thumb.height ?? 320}
            onChange={(event) =>
              patchThumb({ height: event.target.value ? Number(event.target.value) : undefined })
            }
            className={INPUT_CLASS}
          />
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label htmlFor="tool-thumb-page" className={LABEL_CLASS}>
            {t('thumbnail.page')}
          </label>
          <input
            id="tool-thumb-page"
            type="number"
            min={1}
            value={thumb.page ?? ''}
            placeholder="1"
            onChange={(event) =>
              patchThumb({ page: event.target.value ? Number(event.target.value) : undefined })
            }
            className={INPUT_CLASS}
          />
        </div>
        <div>
          <label htmlFor="tool-thumb-at" className={LABEL_CLASS}>
            {t('thumbnail.at')}
          </label>
          <input
            id="tool-thumb-at"
            type="text"
            value={thumb.at ?? ''}
            placeholder="3.0"
            onChange={(event) => patchThumb({ at: event.target.value || undefined })}
            className={INPUT_CLASS}
          />
        </div>
      </div>
    </section>
  );
}

export function ReorderPagesSection({ options, onChange, t }: Readonly<ToolSectionProps>) {
  const order = options.reorder?.order ?? '';
  return (
    <section className="space-y-3">
      <div>
        <label htmlFor="tool-reorder-input" className={LABEL_CLASS}>
          {t('reorder.label')}
        </label>
        <input
          id="tool-reorder-input"
          type="text"
          autoComplete="off"
          value={order}
          placeholder={t('reorder.hint')}
          onChange={(event) =>
            onChange({
              ...options,
              reorder: { ...options.reorder, order: event.target.value || undefined },
            })
          }
          className={INPUT_CLASS}
        />
        <p className={HELP_TEXT_CLASS}>{t('reorder.help')}</p>
      </div>
    </section>
  );
}

export function MediaPackageSection({ options, onChange, t }: Readonly<ToolSectionProps>) {
  const packaging = options.packaging ?? { format: 'hls' as const };
  const format = packaging.format ?? 'hls';
  const [segmentText, setSegmentText] = useState(() =>
    packaging.segmentSeconds !== undefined ? String(packaging.segmentSeconds) : '6'
  );

  useEffect(() => {
    const expected = packaging.segmentSeconds !== undefined ? String(packaging.segmentSeconds) : '';
    setSegmentText((prev) => {
      const clampedPrev = clampOptionalInt(prev, MIN_SEGMENT_SECONDS, MAX_SEGMENT_SECONDS);
      if (clampedPrev === packaging.segmentSeconds) return prev;
      return expected;
    });
  }, [packaging.segmentSeconds]);

  const patchPackaging = (patch: Partial<NonNullable<WebToolOptions['packaging']>>) =>
    onChange({ ...options, packaging: { ...packaging, ...patch } });

  return (
    <section className="space-y-4">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label htmlFor="tool-pkg-format" className={LABEL_CLASS}>
            {t('packaging.format')}
          </label>
          <select
            id="tool-pkg-format"
            value={format}
            onChange={(event) => {
              const nextFormat = event.target.value as 'hls' | 'dash';
              patchPackaging({
                format: nextFormat,
                segmentType: nextFormat === 'dash' ? 'fmp4' : (packaging.segmentType ?? 'ts'),
              });
            }}
            className={SELECT_CLASS}
          >
            <option value="hls">{t('packaging.formats.hls')}</option>
            <option value="dash">{t('packaging.formats.dash')}</option>
          </select>
        </div>

        <div>
          <label htmlFor="tool-pkg-segment-type" className={LABEL_CLASS}>
            {t('packaging.segmentType')}
          </label>
          <select
            id="tool-pkg-segment-type"
            value={format === 'dash' ? 'fmp4' : (packaging.segmentType ?? 'ts')}
            disabled={format === 'dash'}
            onChange={(event) => patchPackaging({ segmentType: event.target.value as 'ts' | 'fmp4' })}
            className={SELECT_CLASS}
          >
            <option value="ts">{t('packaging.segments.ts')}</option>
            <option value="fmp4">{t('packaging.segments.fmp4')}</option>
          </select>
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div>
          <label htmlFor="tool-pkg-seconds" className={LABEL_CLASS}>
            {t('packaging.segmentSeconds')}
          </label>
          <input
            id="tool-pkg-seconds"
            type="number"
            min={MIN_SEGMENT_SECONDS}
            max={MAX_SEGMENT_SECONDS}
            step={1}
            value={segmentText}
            aria-describedby="tool-pkg-seconds-help"
            onChange={(event) => {
              const raw = event.target.value;
              setSegmentText(raw);
              patchPackaging({ segmentSeconds: clampOptionalInt(raw, MIN_SEGMENT_SECONDS, MAX_SEGMENT_SECONDS) });
            }}
            onBlur={() => {
              const clamped = clampOptionalInt(segmentText, MIN_SEGMENT_SECONDS, MAX_SEGMENT_SECONDS);
              setSegmentText(clamped !== undefined ? String(clamped) : '');
            }}
            className={INPUT_CLASS}
          />
          <p id="tool-pkg-seconds-help" className={HELP_TEXT_CLASS}>
            {t('packaging.segmentSecondsHelp')}
          </p>
        </div>
        <div>
          <label htmlFor="tool-pkg-vcodec" className={LABEL_CLASS}>
            {t('packaging.videoCodec')}
          </label>
          <select
            id="tool-pkg-vcodec"
            value={packaging.videoCodec ?? ''}
            onChange={(event) =>
              patchPackaging({
                videoCodec: (event.target.value || undefined) as NonNullable<WebToolOptions['packaging']>['videoCodec'],
              })
            }
            className={SELECT_CLASS}
          >
            <option value="">{t('packaging.auto')}</option>
            <option value="h264">{t('packaging.videoCodecs.h264')}</option>
            <option value="hevc">{t('packaging.videoCodecs.hevc')}</option>
            <option value="vp9">{t('packaging.videoCodecs.vp9')}</option>
            <option value="av1">{t('packaging.videoCodecs.av1')}</option>
          </select>
        </div>
        <div>
          <label htmlFor="tool-pkg-acodec" className={LABEL_CLASS}>
            {t('packaging.audioCodec')}
          </label>
          <select
            id="tool-pkg-acodec"
            value={packaging.audioCodec ?? ''}
            onChange={(event) =>
              patchPackaging({
                audioCodec: (event.target.value || undefined) as NonNullable<WebToolOptions['packaging']>['audioCodec'],
              })
            }
            className={SELECT_CLASS}
          >
            <option value="">{t('packaging.auto')}</option>
            <option value="aac">{t('packaging.audioCodecs.aac')}</option>
            <option value="opus">{t('packaging.audioCodecs.opus')}</option>
          </select>
        </div>
      </div>
    </section>
  );
}

const RESIZE_FIT_VALUES: ReadonlyArray<NonNullable<NonNullable<WebToolOptions['resize']>['fit']>> = [
  'inside',
  'cover',
  'contain',
  'fill',
  'outside',
];

export function ResizeImageSection({ options, onChange, t }: Readonly<ToolSectionProps>) {
  const resize = options.resize ?? {};
  const patchResize = (patch: Partial<NonNullable<WebToolOptions['resize']>>) =>
    onChange({ ...options, resize: { ...resize, ...patch } });
  return (
    <section className="space-y-4">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label htmlFor="tool-resize-width" className={LABEL_CLASS}>
            {t('thumbnail.width')}
          </label>
          <input
            id="tool-resize-width"
            type="number"
            min={1}
            max={MAX_CROP_SIDE}
            value={resize.width ?? ''}
            onChange={(event) => patchResize({ width: parseOptionalPositiveInt(event.target.value) })}
            className={INPUT_CLASS}
          />
        </div>
        <div>
          <label htmlFor="tool-resize-height" className={LABEL_CLASS}>
            {t('thumbnail.height')}
          </label>
          <input
            id="tool-resize-height"
            type="number"
            min={1}
            max={MAX_CROP_SIDE}
            value={resize.height ?? ''}
            onChange={(event) => patchResize({ height: parseOptionalPositiveInt(event.target.value) })}
            className={INPUT_CLASS}
          />
        </div>
      </div>
      <div>
        <label htmlFor="tool-resize-fit" className={LABEL_CLASS}>
          {t('thumbnail.fit')}
        </label>
        <select
          id="tool-resize-fit"
          value={resize.fit ?? 'inside'}
          onChange={(event) =>
            patchResize({ fit: event.target.value as NonNullable<WebToolOptions['resize']>['fit'] })
          }
          className={SELECT_CLASS}
        >
          {RESIZE_FIT_VALUES.map((fit) => (
            <option key={fit} value={fit}>
              {t(`thumbnail.fits.${fit}`)}
            </option>
          ))}
        </select>
      </div>
    </section>
  );
}

export function CropImageSection({ options, onChange, t }: Readonly<ToolSectionProps>) {
  const crop = options.crop ?? {};
  const isCoords = crop.left !== undefined || crop.top !== undefined;
  const patchCrop = (patch: Partial<NonNullable<WebToolOptions['crop']>>) =>
    onChange({ ...options, crop: { ...crop, ...patch } });

  const updateOffset = (axis: 'left' | 'top', raw: string) => {
    const parsed = parseOptionalNonNegativeInt(raw);
    const bounded = parsed !== undefined ? Math.min(MAX_CROP_SIDE, parsed) : undefined;
    const nextLeft = axis === 'left' ? bounded : crop.left;
    const nextTop = axis === 'top' ? bounded : crop.top;
    if (nextLeft === undefined && nextTop === undefined) {
      patchCrop({ left: undefined, top: undefined, position: undefined });
      return;
    }
    patchCrop({
      left: nextLeft ?? 0,
      top: nextTop ?? 0,
      position: undefined,
    });
  };

  return (
    <section className="space-y-4">
      <p className={HELP_TEXT_CLASS}>{t('crop.help')}</p>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label htmlFor="tool-crop-width" className={LABEL_CLASS}>
            {t('thumbnail.width')}
          </label>
          <input
            id="tool-crop-width"
            type="number"
            min={1}
            max={MAX_CROP_SIDE}
            value={crop.width ?? ''}
            onChange={(event) => patchCrop({ width: parseOptionalPositiveInt(event.target.value) })}
            className={INPUT_CLASS}
          />
        </div>
        <div>
          <label htmlFor="tool-crop-height" className={LABEL_CLASS}>
            {t('thumbnail.height')}
          </label>
          <input
            id="tool-crop-height"
            type="number"
            min={1}
            max={MAX_CROP_SIDE}
            value={crop.height ?? ''}
            onChange={(event) => patchCrop({ height: parseOptionalPositiveInt(event.target.value) })}
            className={INPUT_CLASS}
          />
        </div>
      </div>

      <fieldset className="space-y-1">
        <legend className={LABEL_CLASS}>{t('crop.modeLabel')}</legend>
        <div className="flex flex-wrap gap-4">
          <label className={CHECKBOX_ROW_CLASS}>
            <input
              type="radio"
              name="tool-crop-mode"
              checked={!isCoords}
              onChange={() => patchCrop({ left: undefined, top: undefined })}
              className="size-4 accent-accent cursor-pointer"
            />
            <span>{t('crop.modeAnchor')}</span>
          </label>
          <label className={CHECKBOX_ROW_CLASS}>
            <input
              type="radio"
              name="tool-crop-mode"
              checked={isCoords}
              onChange={() => patchCrop({ position: undefined, left: crop.left ?? 0, top: crop.top ?? 0 })}
              className="size-4 accent-accent cursor-pointer"
            />
            <span>{t('crop.modeCoords')}</span>
          </label>
        </div>
      </fieldset>

      {isCoords ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label htmlFor="tool-crop-left" className={LABEL_CLASS}>
              {t('crop.left')}
            </label>
            <input
              id="tool-crop-left"
              type="number"
              min={0}
              max={MAX_CROP_SIDE}
              value={crop.left ?? 0}
              onChange={(event) => updateOffset('left', event.target.value)}
              className={INPUT_CLASS}
            />
          </div>
          <div>
            <label htmlFor="tool-crop-top" className={LABEL_CLASS}>
              {t('crop.top')}
            </label>
            <input
              id="tool-crop-top"
              type="number"
              min={0}
              max={MAX_CROP_SIDE}
              value={crop.top ?? 0}
              onChange={(event) => updateOffset('top', event.target.value)}
              className={INPUT_CLASS}
            />
          </div>
        </div>
      ) : (
        <div>
          <label htmlFor="tool-crop-position" className={LABEL_CLASS}>
            {t('crop.position')}
          </label>
          <select
            id="tool-crop-position"
            value={crop.position ?? 'center'}
            onChange={(event) =>
              patchCrop({
                position: event.target.value as CropPosition,
                left: undefined,
                top: undefined,
              })
            }
            className={SELECT_CLASS}
          >
            {CROP_POSITIONS.map((pos) => (
              <option key={pos} value={pos}>
                {t(`crop.positions.${pos}`)}
              </option>
            ))}
          </select>
        </div>
      )}
    </section>
  );
}

export function TrimMediaSection({ options, onChange, t }: Readonly<ToolSectionProps>) {
  const trim = options.trim ?? {};
  const updateTrim = (field: 'start' | 'end', raw: string) => {
    const nextTrim = { ...trim, [field]: raw.trim() ? raw.trim() : undefined };
    onChange({ ...options, trim: nextTrim.start !== undefined || nextTrim.end !== undefined ? nextTrim : undefined });
  };
  return (
    <section className="space-y-4">
      <p className={HELP_TEXT_CLASS}>{t('trim.help')}</p>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label htmlFor="tool-trim-start" className={LABEL_CLASS}>
            {t('trim.start')}
          </label>
          <input
            id="tool-trim-start"
            type="text"
            value={trim.start !== undefined ? String(trim.start) : ''}
            placeholder="00:00:00"
            onChange={(event) => updateTrim('start', event.target.value)}
            className={INPUT_CLASS}
          />
        </div>
        <div>
          <label htmlFor="tool-trim-end" className={LABEL_CLASS}>
            {t('trim.end')}
          </label>
          <input
            id="tool-trim-end"
            type="text"
            value={trim.end !== undefined ? String(trim.end) : ''}
            placeholder="00:01:30"
            onChange={(event) => updateTrim('end', event.target.value)}
            className={INPUT_CLASS}
          />
        </div>
      </div>
    </section>
  );
}

const EXTRACT_AUDIO_FORMAT_VALUES: ReadonlyArray<NonNullable<NonNullable<WebToolOptions['extractAudio']>['format']>> = [
  'mp3',
  'aac',
  'wav',
  'flac',
  'm4a',
  'ogg',
  'opus',
  'aiff',
  'wma',
];

export function ExtractAudioSection({ options, onChange, t }: Readonly<ToolSectionProps>) {
  const format = options.extractAudio?.format ?? 'mp3';
  return (
    <section className="space-y-4">
      <div>
        <label htmlFor="tool-extract-audio-format" className={LABEL_CLASS}>
          {t('extractAudio.format')}
        </label>
        <select
          id="tool-extract-audio-format"
          value={format}
          onChange={(event) =>
            onChange({
              ...options,
              extractAudio: {
                format: event.target.value as NonNullable<WebToolOptions['extractAudio']>['format'],
              },
            })
          }
          className={SELECT_CLASS}
        >
          {EXTRACT_AUDIO_FORMAT_VALUES.map((value) => (
            <option key={value} value={value}>
              {value.toUpperCase()}
            </option>
          ))}
        </select>
      </div>
    </section>
  );
}
