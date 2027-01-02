'use client';

import React, { useEffect, useRef, useState } from 'react';
import { useTranslations } from '#intl';
import { X } from 'lucide-react';
import { useModalDialog } from '@/hooks/useModalDialog';
import { defaultToolOptions, PDF_TOOL_DEFAULT_COLORS, type MetadataEditsMap, type WebTool, type WebToolOptions } from '@/lib/tools/tool-names';
import { HELP_TEXT_CLASS, INPUT_CLASS, LABEL_CLASS, SECTION_HEADING_CLASS, SELECT_CLASS } from '../workbench/options/section-primitives';
import {
  CHECKBOX_ROW_CLASS,
  ColorField,
  parseOptionalNumberInput,
  PDF_ACCESS_TOOLS,
  PdfAccessSection,
  type OptionsTranslator,
} from './ToolOptionPrimitives';
import {
  CreateThumbnailSection,
  CropImageSection,
  EditMetadataSection,
  ExtractAudioSection,
  MediaPackageSection,
  RedactPdfSection,
  ReorderPagesSection,
  ResizeImageSection,
  SignPdfSection,
  TrimMediaSection,
} from './ToolExtraOptionSections';
import {
  CropPdfSection,
  NupPdfSection,
  PageNumbersSection,
} from './ToolPdfExtraOptionSections';

/** Each archive format and the key of its label: a key cannot hold a dot. */
const ARCHIVE_FORMATS = [
  ['zip', 'zip'],
  ['7z', '7z'],
  ['tar', 'tar'],
  ['tar.gz', 'tarGz'],
  ['tar.bz2', 'tarBz2'],
  ['tar.zst', 'tarZst'],
  ['tar.xz', 'tarXz'],
] as const;
const ROTATIONS = [90, 180, 270] as const;
const PROTECT_PRINT_MODES = ['full', 'low', 'none'] as const;
const PROTECT_MODIFY_MODES = ['none', 'assembly', 'form', 'annotate', 'all'] as const;
const WATERMARK_POSITIONS = [
  ['center', 'posCenter'],
  ['tile', 'posTile'],
  ['top-left', 'posTopLeft'],
  ['top-center', 'posTopCenter'],
  ['top-right', 'posTopRight'],
  ['center-left', 'posCenterLeft'],
  ['center-right', 'posCenterRight'],
  ['bottom-left', 'posBottomLeft'],
  ['bottom-center', 'posBottomCenter'],
  ['bottom-right', 'posBottomRight'],
] as const;

type Rotation = (typeof ROTATIONS)[number];

interface SectionProps {
  options: WebToolOptions;
  onChange: (next: WebToolOptions) => void;
  t: OptionsTranslator;
}

function ArchiveSection({ options, onChange, t }: Readonly<SectionProps>) {
  return (
    <section>
      <label htmlFor="tool-archive-format" className={LABEL_CLASS}>{t('format.label')}</label>
      <select id="tool-archive-format" value={options.format ?? 'zip'} onChange={(e) => onChange({ ...options, format: e.target.value })} className={SELECT_CLASS}>
        {ARCHIVE_FORMATS.map(([format, key]) => <option key={format} value={format}>{t(`format.${key}`)}</option>)}
      </select>
    </section>
  );
}

function SplitSection({ options, onChange, t }: Readonly<SectionProps>) {
  const byRanges = options.split?.ranges !== undefined;
  const byEveryN = !byRanges && options.split?.everyNPages !== undefined;
  return (
    <section className="space-y-3">
      <fieldset>
        <legend className={LABEL_CLASS}>{t('split.label')}</legend>
        <label className={CHECKBOX_ROW_CLASS}>
          <input type="radio" name="tool-split-mode" checked={!byRanges && !byEveryN} onChange={() => onChange({ ...options, split: {} })} className="size-4 accent-accent cursor-pointer" />
          {t('split.every')}
        </label>
        <label className={CHECKBOX_ROW_CLASS}>
          <input type="radio" name="tool-split-mode" checked={byRanges} onChange={() => onChange({ ...options, split: { ranges: '' } })} className="size-4 accent-accent cursor-pointer" />
          {t('split.ranges')}
        </label>
        <label className={CHECKBOX_ROW_CLASS}>
          <input type="radio" name="tool-split-mode" checked={byEveryN} onChange={() => onChange({ ...options, split: { everyNPages: 2 } })} className="size-4 accent-accent cursor-pointer" />
          {t('split.everyN')}
        </label>
      </fieldset>
      {byEveryN && (
        <div>
          <label htmlFor="tool-split-every-n" className={LABEL_CLASS}>{t('split.everyNLabel')}</label>
          <input
            id="tool-split-every-n" type="number" min={1} max={1000} value={options.split?.everyNPages ?? 2}
            onChange={(e) => onChange({ ...options, split: { everyNPages: Math.max(1, Number(e.target.value) || 1) } })}
            className={INPUT_CLASS}
          />
        </div>
      )}
      {byRanges && (
        <div>
          <label htmlFor="tool-split-ranges" className={LABEL_CLASS}>{t('split.rangesLabel')}</label>
          <input
            id="tool-split-ranges" type="text" inputMode="text" autoComplete="off" value={options.split?.ranges ?? ''}
            placeholder={t('split.rangesHint')} onChange={(e) => onChange({ ...options, split: { ranges: e.target.value } })}
            className={INPUT_CLASS}
          />
          <p className={HELP_TEXT_CLASS}>{t('split.rangesHelp')}</p>
        </div>
      )}
    </section>
  );
}

function RotateSection({ options, onChange, t }: Readonly<SectionProps>) {
  const rotation = options.rotate?.rotation ?? 90;
  const setRotate = (next: { rotation?: Rotation; pages?: string }) => onChange({ ...options, rotate: { ...options.rotate, ...next } });
  return (
    <section className="space-y-3">
      <fieldset>
        <legend className={LABEL_CLASS}>{t('rotate.label')}</legend>
        {ROTATIONS.map((degrees) => (
          <label key={degrees} className={CHECKBOX_ROW_CLASS}>
            <input type="radio" name="tool-rotation" checked={rotation === degrees} onChange={() => setRotate({ rotation: degrees })} className="size-4 accent-accent cursor-pointer" />
            {t(`rotate.r${degrees}`)}
          </label>
        ))}
      </fieldset>
      <div>
        <label htmlFor="tool-rotate-pages" className={LABEL_CLASS}>{t('rotate.pagesLabel')}</label>
        <input
          id="tool-rotate-pages" type="text" autoComplete="off" value={options.rotate?.pages ?? ''}
          placeholder={t('rotate.pagesHint')} onChange={(e) => setRotate({ pages: e.target.value.trim() === '' ? undefined : e.target.value })}
          className={INPUT_CLASS}
        />
        <p className={HELP_TEXT_CLASS}>{t('rotate.pagesHelp')}</p>
      </div>
    </section>
  );
}

function ProtectSection({ options, onChange, t }: Readonly<SectionProps>) {
  const protect = options.protect ?? {};
  const perms = protect.permissions ?? {};
  const setProtect = (patch: Partial<NonNullable<WebToolOptions['protect']>>) =>
    onChange({ ...options, protect: { ...protect, ...patch } });
  const setPerm = (patch: Partial<NonNullable<NonNullable<WebToolOptions['protect']>['permissions']>>) =>
    setProtect({ permissions: { ...perms, ...patch } });

  return (
    <>
      <section className="space-y-4">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label htmlFor="tool-protect-user" className={LABEL_CLASS}>{t('protect.userPassword')}</label>
            <input
              id="tool-protect-user" type="password" autoComplete="off" value={protect.userPassword ?? ''}
              onChange={(e) => setProtect({ userPassword: e.target.value || undefined })}
              className={INPUT_CLASS}
            />
          </div>
          <div>
            <label htmlFor="tool-protect-owner" className={LABEL_CLASS}>{t('protect.ownerPassword')}</label>
            <input
              id="tool-protect-owner" type="password" autoComplete="off" value={protect.ownerPassword ?? ''}
              onChange={(e) => setProtect({ ownerPassword: e.target.value || undefined })}
              className={INPUT_CLASS}
            />
          </div>
        </div>
        <div>
          <label htmlFor="tool-protect-keylength" className={LABEL_CLASS}>{t('protect.keyLength')}</label>
          <select
            id="tool-protect-keylength"
            value={protect.keyLength ?? 256}
            onChange={(e) => setProtect({ keyLength: Number(e.target.value) as 128 | 256 })}
            className={SELECT_CLASS}
          >
            <option value={256}>{t('protect.key256')}</option>
            <option value={128}>{t('protect.key128')}</option>
          </select>
        </div>
      </section>
      <section className="space-y-3">
        <h3 className={SECTION_HEADING_CLASS}>{t('protect.permissions')}</h3>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label htmlFor="tool-protect-perm-print" className={LABEL_CLASS}>{t('protect.permPrint')}</label>
            <select
              id="tool-protect-perm-print"
              value={perms.print ?? 'full'}
              onChange={(e) => setPerm({ print: e.target.value as 'none' | 'low' | 'full' })}
              className={SELECT_CLASS}
            >
              {PROTECT_PRINT_MODES.map((mode) => (
                <option key={mode} value={mode}>{t(`protect.printOptions.${mode}`)}</option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="tool-protect-perm-modify" className={LABEL_CLASS}>{t('protect.permModify')}</label>
            <select
              id="tool-protect-perm-modify"
              value={perms.modify ?? 'none'}
              onChange={(e) =>
                setPerm({ modify: e.target.value as 'none' | 'assembly' | 'annotate' | 'form' | 'all' })
              }
              className={SELECT_CLASS}
            >
              {PROTECT_MODIFY_MODES.map((mode) => (
                <option key={mode} value={mode}>{t(`protect.modifyOptions.${mode}`)}</option>
              ))}
            </select>
          </div>
        </div>
        <div className="space-y-1">
          <label className={CHECKBOX_ROW_CLASS}>
            <input
              id="tool-protect-perm-extract"
              type="checkbox"
              checked={perms.extract === true}
              onChange={(e) => setPerm({ extract: e.target.checked })}
              className="size-4 accent-accent cursor-pointer"
            />
            <span className="select-none">{t('protect.permCopy')}</span>
          </label>
          <label className={CHECKBOX_ROW_CLASS}>
            <input
              id="tool-protect-perm-annotate"
              type="checkbox"
              checked={perms.annotate === true}
              onChange={(e) => setPerm({ annotate: e.target.checked })}
              className="size-4 accent-accent cursor-pointer"
            />
            <span className="select-none">{t('protect.permAnnotate')}</span>
          </label>
        </div>
      </section>
    </>
  );
}

function UnlockSection({ options, onChange, t }: Readonly<SectionProps>) {
  const unlock = options.unlock ?? {};
  return (
    <section className="space-y-4">
      <div>
        <label htmlFor="tool-unlock-pass" className={LABEL_CLASS}>{t('unlock.password')}</label>
        <input
          id="tool-unlock-pass" type="password" autoComplete="off" value={unlock.password ?? options.password ?? ''}
          onChange={(e) => onChange({ ...options, unlock: { ...unlock, password: e.target.value || undefined }, password: e.target.value || undefined })}
          className={INPUT_CLASS}
        />
      </div>
      <label className={CHECKBOX_ROW_CLASS}>
        <input
          type="checkbox"
          checked={unlock.confirmEditRights ?? options.confirmEditRights ?? false}
          onChange={(e) => onChange({ ...options, unlock: { ...unlock, confirmEditRights: e.target.checked }, confirmEditRights: e.target.checked })}
          className="size-4 accent-accent cursor-pointer"
        />
        <span className="select-none">{t('unlock.confirmRights')}</span>
      </label>
    </section>
  );
}

function WatermarkTextFields({
  watermark,
  onPatch,
  t,
}: Readonly<{
  watermark: NonNullable<WebToolOptions['watermark']>;
  onPatch: (patch: Partial<NonNullable<WebToolOptions['watermark']>>) => void;
  t: OptionsTranslator;
}>) {
  return (
    <div className="space-y-4">
      <div>
        <label htmlFor="tool-wm-text" className={LABEL_CLASS}>{t('watermark.text')}</label>
        <input
          id="tool-wm-text" type="text" autoComplete="off" value={watermark.text ?? ''}
          placeholder={t('watermark.textHint')}
          onChange={(e) => onPatch({ type: 'text', text: e.target.value || undefined })}
          className={INPUT_CLASS}
        />
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label htmlFor="tool-wm-font-size" className={LABEL_CLASS}>{t('watermark.fontSize')}</label>
          <input
            id="tool-wm-font-size"
            type="number"
            min={6}
            max={200}
            step={1}
            placeholder="36"
            value={watermark.fontSize ?? ''}
            onChange={(e) => onPatch({ fontSize: parseOptionalNumberInput(e.target.value) })}
            className={INPUT_CLASS}
          />
        </div>
        <ColorField
          id="tool-wm-font-color"
          label={t('watermark.fontColor')}
          pickerAriaLabel={t('watermark.fontColorPicker')}
          value={watermark.fontColor}
          defaultHex={PDF_TOOL_DEFAULT_COLORS.watermarkText}
          onChange={(fontColor) => onPatch({ fontColor })}
        />
      </div>
    </div>
  );
}

function WatermarkImageFields({
  watermark,
  imageError,
  wmImageInputRef,
  onImagePick,
  onPatch,
  t,
}: Readonly<{
  watermark: NonNullable<WebToolOptions['watermark']>;
  imageError: string | null;
  wmImageInputRef: React.RefObject<HTMLInputElement | null>;
  onImagePick: (event: React.ChangeEvent<HTMLInputElement>) => void;
  onPatch: (patch: Partial<NonNullable<WebToolOptions['watermark']>>) => void;
  t: OptionsTranslator;
}>) {
  return (
    <div className="space-y-3">
      <div>
        <label htmlFor="tool-wm-image" className={LABEL_CLASS}>{t('watermark.imageLabel')}</label>
        <input
          ref={wmImageInputRef}
          id="tool-wm-image"
          type="file"
          tabIndex={-1}
          accept="image/png,image/jpeg"
          onChange={onImagePick}
          className="sr-only"
        />
        <div>
          <button
            type="button"
            onClick={() => wmImageInputRef.current?.click()}
            className="mt-1.5 min-h-[44px] px-3 rounded-xs border border-rule bg-sunken text-sm font-medium text-ink hover:border-rule-strong hover:bg-canvas transition-colors cursor-pointer"
          >
            {t('watermark.imagePick')}
          </button>
        </div>
        {watermark.image && (
          <div className="mt-2 flex items-center justify-between gap-2 text-xs text-success">
            <span>{t('watermark.imageLoaded')}</span>
            <button
              type="button"
              onClick={() => onPatch({ image: undefined, imageType: undefined })}
              className="min-h-[44px] px-3 rounded-xs border border-rule text-ink hover:bg-sunken cursor-pointer"
            >
              {t('watermark.clearImage')}
            </button>
          </div>
        )}
        {imageError && (
          <p role="alert" className="mt-1 text-xs text-danger">
            {imageError}
          </p>
        )}
      </div>
      <div>
        <label htmlFor="tool-wm-scale" className={LABEL_CLASS}>{t('watermark.scale')}</label>
        <input
          id="tool-wm-scale"
          type="number"
          min={0.05}
          max={5}
          step={0.05}
          value={watermark.scale ?? 1}
          onChange={(e) => onPatch({ scale: parseOptionalNumberInput(e.target.value) })}
          className={INPUT_CLASS}
        />
      </div>
    </div>
  );
}

function WatermarkSection({
  options,
  onChange,
  t,
  isPdf = true,
}: Readonly<SectionProps & { isPdf?: boolean }>) {
  const watermark = options.watermark ?? {};
  const mode = watermark.type === 'image' ? 'image' : 'text';
  const [imageError, setImageError] = useState<string | null>(null);
  const wmImageInputRef = useRef<HTMLInputElement | null>(null);
  const setWatermark = (patch: Partial<NonNullable<WebToolOptions['watermark']>>) =>
    onChange({ ...options, watermark: { ...watermark, ...patch } });

  const handleImagePick = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    setImageError(null);
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) {
      setImageError(t('watermark.imageTooLarge'));
      return;
    }
    const lower = file.name.toLowerCase();
    const isPng = file.type === 'image/png' || lower.endsWith('.png');
    const isJpeg = file.type === 'image/jpeg' || lower.endsWith('.jpg') || lower.endsWith('.jpeg');
    if (!isPng && !isJpeg) {
      setImageError(t('watermark.imageUnsupported'));
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setWatermark({
          type: 'image',
          image: reader.result,
          imageType: isPng ? 'png' : 'jpeg',
        });
      }
    };
    reader.readAsDataURL(file);
  };

  return (
    <section className="space-y-4">
      <fieldset className="space-y-1">
        <legend className={LABEL_CLASS}>{t('watermark.modeLabel')}</legend>
        <div className="flex flex-wrap gap-4">
          <label className={CHECKBOX_ROW_CLASS}>
            <input
              type="radio"
              name="tool-wm-mode"
              checked={mode === 'text'}
              onChange={() => setWatermark({ type: 'text' })}
              className="size-4 accent-accent cursor-pointer"
            />
            <span>{t('watermark.modeText')}</span>
          </label>
          <label className={CHECKBOX_ROW_CLASS}>
            <input
              type="radio"
              name="tool-wm-mode"
              checked={mode === 'image'}
              onChange={() => setWatermark({ type: 'image' })}
              className="size-4 accent-accent cursor-pointer"
            />
            <span>{t('watermark.modeImage')}</span>
          </label>
        </div>
      </fieldset>

      {mode === 'text' ? (
        <WatermarkTextFields watermark={watermark} onPatch={setWatermark} t={t} />
      ) : (
        <WatermarkImageFields
          watermark={watermark}
          imageError={imageError}
          wmImageInputRef={wmImageInputRef}
          onImagePick={handleImagePick}
          onPatch={setWatermark}
          t={t}
        />
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label htmlFor="tool-wm-position" className={LABEL_CLASS}>{t('watermark.position')}</label>
          <select
            id="tool-wm-position"
            value={watermark.position ?? 'center'}
            onChange={(e) => setWatermark({ position: e.target.value as NonNullable<WebToolOptions['watermark']>['position'] })}
            className={SELECT_CLASS}
          >
            {WATERMARK_POSITIONS.map(([pos, key]) => (
              <option key={pos} value={pos}>{t(`watermark.${key}`)}</option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="tool-wm-opacity" className={LABEL_CLASS}>{t('watermark.opacity')}</label>
          <input
            id="tool-wm-opacity" type="number" min={0.05} max={1} step={0.05} value={watermark.opacity ?? 0.3}
            onChange={(e) => setWatermark({ opacity: parseOptionalNumberInput(e.target.value) })}
            className={INPUT_CLASS}
          />
        </div>
      </div>
      <div className={isPdf ? 'grid grid-cols-1 sm:grid-cols-2 gap-4' : undefined}>
        <div>
          <label htmlFor="tool-wm-rotation" className={LABEL_CLASS}>{t('watermark.rotation')}</label>
          <input
            id="tool-wm-rotation" type="number" min={-180} max={180} step={15} value={watermark.rotation ?? (mode === 'image' ? 0 : -45)}
            onChange={(e) => setWatermark({ rotation: parseOptionalNumberInput(e.target.value) })}
            className={INPUT_CLASS}
          />
        </div>
        {isPdf && (
          <div>
            <label htmlFor="tool-wm-layer" className={LABEL_CLASS}>{t('watermark.layer')}</label>
            <select
              id="tool-wm-layer"
              value={watermark.layer ?? 'over'}
              onChange={(e) => setWatermark({ layer: e.target.value as 'over' | 'under' })}
              className={SELECT_CLASS}
            >
              <option value="over">{t('watermark.layerOver')}</option>
              <option value="under">{t('watermark.layerUnder')}</option>
            </select>
          </div>
        )}
      </div>
      {isPdf && (
        <div>
          <label htmlFor="tool-wm-pages" className={LABEL_CLASS}>{t('watermark.pages')}</label>
          <input
            id="tool-wm-pages" type="text" autoComplete="off" value={watermark.pages ?? ''}
            placeholder={t('watermark.pagesHint')}
            onChange={(e) => setWatermark({ pages: e.target.value || undefined })}
            className={INPUT_CLASS}
          />
        </div>
      )}
    </section>
  );
}

function PageRangeSection({ options, onChange, t }: Readonly<SectionProps>) {
  return (
    <section className="space-y-3">
      <div>
        <label htmlFor="tool-pages-input" className={LABEL_CLASS}>{t('pages.label')}</label>
        <input
          id="tool-pages-input" type="text" autoComplete="off" value={options.pages ?? ''}
          placeholder={t('pages.hint')} onChange={(e) => onChange({ ...options, pages: e.target.value || undefined })}
          className={INPUT_CLASS}
        />
        <p className={HELP_TEXT_CLASS}>{t('pages.help')}</p>
      </div>
    </section>
  );
}

function PasswordOnlySection({ options, onChange, t }: Readonly<SectionProps>) {
  return (
    <section className="space-y-3">
      <div>
        <label htmlFor="tool-pass-input" className={LABEL_CLASS}>{t('password.label')}</label>
        <input
          id="tool-pass-input" type="password" autoComplete="off" value={options.password ?? ''}
          placeholder={t('password.hint')} onChange={(e) => onChange({ ...options, password: e.target.value || undefined })}
          className={INPUT_CLASS}
        />
      </div>
    </section>
  );
}

function MediaWatermarkSection(props: Readonly<SectionProps>) {
  return <WatermarkSection {...props} isPdf={false} />;
}

const SECTIONS: Partial<Record<WebTool, (props: Readonly<SectionProps>) => React.ReactElement>> = {
  'archive-create': ArchiveSection,
  'archive-extract': PasswordOnlySection,
  split: SplitSection,
  rotate: RotateSection,
  protect: ProtectSection,
  unlock: UnlockSection,
  watermark: WatermarkSection,
  'watermark-image': MediaWatermarkSection,
  'watermark-video': MediaWatermarkSection,
  'extract-pages': PageRangeSection,
  'delete-pages': PageRangeSection,
  'reorder-pages': ReorderPagesSection,
  'sign-pdf': SignPdfSection,
  'redact-pdf': RedactPdfSection,
  'edit-metadata': EditMetadataSection,
  'create-thumbnail': CreateThumbnailSection,
  'media-package': MediaPackageSection,
  'resize-image': ResizeImageSection,
  'crop-image': CropImageSection,
  'trim-video': TrimMediaSection,
  'trim-audio': TrimMediaSection,
  'extract-audio': ExtractAudioSection,
  'page-numbers': PageNumbersSection,
  'crop-pdf': CropPdfSection,
  'nup-pdf': NupPdfSection,
};

interface ToolOptionsModalProps {
  tool: WebTool;
  /** The name the dialog's heading carries: the page's title. */
  toolName: string;
  initialOptions: WebToolOptions;
  onSave: (options: WebToolOptions) => void;
  onClose: () => void;
}

/** The options dialog of a tool page, in the shell of the converter's options dialog. */
export default function ToolOptionsModal({ tool, toolName, initialOptions, onSave, onClose }: Readonly<ToolOptionsModalProps>) {
  const t = useTranslations('tools.options');
  const tModal = useTranslations('options.modal');
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [options, setOptions] = useState<WebToolOptions>(initialOptions);
  const touchedMetadataKeysRef = useRef<Set<string>>(new Set());
  useModalDialog(dialogRef, true, onClose);
  const Section = SECTIONS[tool];
  const showPdfAccess = PDF_ACCESS_TOOLS.has(tool);

  const handleOptionsChange = (next: WebToolOptions) => {
    if (tool === 'edit-metadata') {
      const prevSet = options.metadata?.set ?? {};
      const nextSet = next.metadata?.set ?? {};
      const keys = new Set([...Object.keys(prevSet), ...Object.keys(nextSet)]);
      for (const key of keys) {
        if (prevSet[key] !== nextSet[key]) touchedMetadataKeysRef.current.add(key);
      }
    }
    setOptions(next);
  };

  useEffect(() => {
    if (tool !== 'edit-metadata') return;
    const incoming = initialOptions.metadata?.set;
    if (!incoming) return;
    setOptions((current) => {
      const currentSet = current.metadata?.set ?? {};
      const merged: MetadataEditsMap = { ...currentSet };
      let changed = false;
      for (const [key, value] of Object.entries(incoming)) {
        if (touchedMetadataKeysRef.current.has(key) || currentSet[key] !== undefined) continue;
        merged[key] = value;
        changed = true;
      }
      if (!changed) return current;
      return { ...current, metadata: { ...current.metadata, set: merged } };
    });
  }, [tool, initialOptions]);

  return (
    <dialog ref={dialogRef} aria-labelledby="tool-options-title" className="w-[calc(100dvw-1.5rem)] max-w-lg rounded-xs p-0 bg-surface text-ink border border-rule shadow-elev-2">
      <div className="px-5 sm:px-6 py-4 border-b border-rule flex items-center justify-between gap-4">
        <h2 id="tool-options-title" className="text-lg font-semibold leading-snug text-ink">{t('label', { tool: toolName })}</h2>
        <button
          type="button" aria-label={tModal('close')} onClick={onClose}
          className="inline-flex items-center justify-center min-w-[44px] min-h-[44px] rounded-xs border border-rule text-ink-3 hover:text-ink hover:border-accent transition-colors cursor-pointer shrink-0"
        >
          <X className="w-4 h-4" />
        </button>
      </div>
      <div className="px-5 sm:px-6 py-5 space-y-6 max-h-[70dvh] overflow-y-auto divide-y divide-rule [&>section:not(:first-child)]:pt-5">
        {Section && <Section options={options} onChange={handleOptionsChange} t={t} />}
        {showPdfAccess && <PdfAccessSection options={options} onChange={handleOptionsChange} t={t} />}
      </div>
      <div className="px-5 sm:px-6 py-4 bg-sunken/50 border-t border-rule rounded-b-xs flex items-center justify-between gap-3">
        <button
          type="button" onClick={() => handleOptionsChange(defaultToolOptions(tool))}
          className="transition-colors min-h-[44px] px-4 rounded-xs border border-rule text-sm font-medium text-ink-2 hover:text-ink hover:border-accent cursor-pointer"
        >
          {tModal('reset')}
        </button>
        <button
          type="button" onClick={() => { onSave(options); onClose(); }}
          className="btn-primary min-h-[44px] px-5 rounded-xs text-sm font-medium cursor-pointer"
        >
          {tModal('apply')}
        </button>
      </div>
    </dialog>
  );
}
