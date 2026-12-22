'use client';

import React, { useRef, useState } from 'react';
import type { useTranslations } from '#intl';
import type { MetadataEditsMap, WebToolOptions } from '@/lib/tools/tool-names';
import { HELP_TEXT_CLASS, INPUT_CLASS, LABEL_CLASS, parseOptionalPositiveInt, SELECT_CLASS } from '../workbench/options/section-primitives';

type OptionsTranslator = ReturnType<typeof useTranslations<'tools.options'>>;

export interface ToolSectionProps {
  options: WebToolOptions;
  onChange: (next: WebToolOptions) => void;
  t: OptionsTranslator;
}

const CHECKBOX_ROW = 'flex items-center gap-3 min-h-[44px] text-sm font-normal text-ink cursor-pointer';
const PICK_FILE_BTN_CLASS =
  'mt-1.5 min-h-[44px] px-3 rounded-xs border border-rule bg-sunken text-sm font-medium text-ink hover:border-rule-strong hover:bg-canvas transition-colors cursor-pointer';
const TEXTAREA_CLASS =
  'mt-1.5 w-full p-3 rounded-xs bg-canvas border border-rule-strong font-mono text-xs text-ink';

const MAX_P12_UPLOAD_BYTES = 256 * 1024;
const MAX_PEM_UPLOAD_BYTES = 128 * 1024;

const METADATA_FIELD_KEYS = [
  ['Title', 'title'],
  ['Author', 'author'],
  ['Subject', 'subject'],
  ['Keywords', 'keywords'],
  ['Artist', 'artist'],
  ['Copyright', 'copyright'],
  ['Description', 'description'],
] as const;

function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK = 16_384;
  let binary = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    const slice = bytes.subarray(i, i + CHUNK);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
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
          <label className={CHECKBOX_ROW}>
            <input
              type="radio"
              name="sign-cred-mode"
              checked={credMode === 'p12'}
              onChange={() => switchMode('p12')}
              className="size-4 accent-accent cursor-pointer"
            />
            <span>{t('sign.modeP12')}</span>
          </label>
          <label className={CHECKBOX_ROW}>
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
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label htmlFor="tool-sign-reason" className={LABEL_CLASS}>
            {t('sign.reason')}
          </label>
          <input
            id="tool-sign-reason"
            type="text"
            value={sign.reason ?? ''}
            onChange={(event) => patchSign({ reason: event.target.value || undefined })}
            className={INPUT_CLASS}
          />
        </div>
        <div>
          <label htmlFor="tool-sign-location" className={LABEL_CLASS}>
            {t('sign.location')}
          </label>
          <input
            id="tool-sign-location"
            type="text"
            value={sign.location ?? ''}
            onChange={(event) => patchSign({ location: event.target.value || undefined })}
            className={INPUT_CLASS}
          />
        </div>
      </div>
    </section>
  );
}

export function RedactPdfSection({ options, onChange, t }: Readonly<ToolSectionProps>) {
  const redact = options.redact ?? {};
  const patchRedact = (patch: Partial<NonNullable<WebToolOptions['redact']>>) =>
    onChange({ ...options, redact: { ...redact, ...patch } });

  const patternsText = (redact.patterns ?? []).join('\n');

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
            value={redact.overlayText ?? ''}
            placeholder={t('redact.overlayPlaceholder')}
            onChange={(event) => patchRedact({ overlayText: event.target.value || undefined })}
            className={INPUT_CLASS}
          />
        </div>
      </div>

      <div className="space-y-1">
        <label className={CHECKBOX_ROW}>
          <input
            type="checkbox"
            checked={Boolean(redact.caseSensitive)}
            onChange={(event) => patchRedact({ caseSensitive: event.target.checked })}
            className="size-4 accent-accent cursor-pointer"
          />
          <span>{t('redact.caseSensitive')}</span>
        </label>
        <label className={CHECKBOX_ROW}>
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

  const updateField = (field: string, value: string) => {
    const nextSet: MetadataEditsMap = { ...currentSet };
    if (value.trim() === '') {
      delete nextSet[field];
    } else {
      nextSet[field] = value;
    }
    onChange({
      ...options,
      metadata: { ...options.metadata, set: Object.keys(nextSet).length > 0 ? nextSet : undefined },
    });
  };

  return (
    <section className="space-y-3">
      <p className={HELP_TEXT_CLASS}>{t('metadata.help')}</p>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        {METADATA_FIELD_KEYS.map(([apiKey, msgKey]) => (
          <div key={apiKey} className={apiKey === 'Description' ? 'sm:col-span-2' : undefined}>
            <label htmlFor={`tool-meta-${msgKey}`} className={LABEL_CLASS}>
              {t(`metadata.fields.${msgKey}`)}
            </label>
            <input
              id={`tool-meta-${msgKey}`}
              type="text"
              value={typeof currentSet[apiKey] === 'string' ? currentSet[apiKey] : ''}
              onChange={(event) => updateField(apiKey, event.target.value)}
              className={INPUT_CLASS}
            />
          </div>
        ))}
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
            min={1}
            max={60}
            value={packaging.segmentSeconds ?? 6}
            onChange={(event) =>
              patchPackaging({ segmentSeconds: event.target.value ? Number(event.target.value) : undefined })
            }
            className={INPUT_CLASS}
          />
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
            max={32767}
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
            max={32767}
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
  const patchCrop = (patch: Partial<NonNullable<WebToolOptions['crop']>>) =>
    onChange({ ...options, crop: { ...crop, ...patch } });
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
            max={32767}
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
            max={32767}
            value={crop.height ?? ''}
            onChange={(event) => patchCrop({ height: parseOptionalPositiveInt(event.target.value) })}
            className={INPUT_CLASS}
          />
        </div>
      </div>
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
