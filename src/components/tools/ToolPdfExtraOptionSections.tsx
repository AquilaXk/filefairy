'use client';

import React, { useEffect, useState } from 'react';
import {
  PDF_TOOL_DEFAULT_COLORS,
  type WebToolOptions,
} from '@/lib/tools/tool-names';
import type { PdfPageNumberPosition } from '@/lib/conversions/pdf-postprocess/page-numbers';
import type {
  PdfNupCount,
  PdfNupOrientation,
  PdfNupPageSize,
} from '@/lib/conversions/pdf-postprocess/nup';
import {
  HELP_TEXT_CLASS,
  INPUT_CLASS,
  LABEL_CLASS,
  SELECT_CLASS,
} from '../workbench/options/section-primitives';
import {
  CHECKBOX_ROW_CLASS,
  clampOptionalFloat,
  clampOptionalInt,
  ColorField,
  parseOptionalNumberInput,
  type OptionsTranslator,
} from './ToolOptionPrimitives';

interface SectionProps {
  options: WebToolOptions;
  onChange: (next: WebToolOptions) => void;
  t: OptionsTranslator;
}

const PAGE_NUMBER_POSITIONS: ReadonlyArray<
  readonly [PdfPageNumberPosition, 'posBottomCenter' | 'posBottomRight' | 'posBottomLeft' | 'posTopCenter' | 'posTopRight' | 'posTopLeft']
> = [
  ['bottom-center', 'posBottomCenter'],
  ['bottom-right', 'posBottomRight'],
  ['bottom-left', 'posBottomLeft'],
  ['top-center', 'posTopCenter'],
  ['top-right', 'posTopRight'],
  ['top-left', 'posTopLeft'],
];

const NUP_COUNTS: ReadonlyArray<PdfNupCount> = [2, 4, 6, 9];
const NUP_ORIENTATIONS: ReadonlyArray<PdfNupOrientation> = ['auto', 'portrait', 'landscape'];
const NUP_PAGE_SIZES: ReadonlyArray<PdfNupPageSize> = ['a4', 'letter'];

export function PageNumbersSection({ options, onChange, t }: Readonly<SectionProps>) {
  const pageNumbers = options.pageNumbers ?? {};
  const patch = (next: Partial<NonNullable<WebToolOptions['pageNumbers']>>) =>
    onChange({ ...options, pageNumbers: { ...pageNumbers, ...next } });

  return (
    <section className="space-y-4">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label htmlFor="tool-pagenum-position" className={LABEL_CLASS}>
            {t('pageNumbers.position')}
          </label>
          <select
            id="tool-pagenum-position"
            value={pageNumbers.position ?? 'bottom-center'}
            onChange={(e) => patch({ position: e.target.value as PdfPageNumberPosition })}
            className={SELECT_CLASS}
          >
            {PAGE_NUMBER_POSITIONS.map(([pos, key]) => (
              <option key={pos} value={pos}>
                {t(`pageNumbers.${key}`)}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="tool-pagenum-start" className={LABEL_CLASS}>
            {t('pageNumbers.startNumber')}
          </label>
          <input
            id="tool-pagenum-start"
            type="number"
            min={-999999}
            max={999999}
            step={1}
            value={pageNumbers.startNumber ?? ''}
            placeholder="1"
            onChange={(e) => patch({ startNumber: clampOptionalInt(e.target.value, -999999, 999999) })}
            className={INPUT_CLASS}
          />
        </div>
      </div>

      <div>
        <label htmlFor="tool-pagenum-format" className={LABEL_CLASS}>
          {t('pageNumbers.format')}
        </label>
        <input
          id="tool-pagenum-format"
          type="text"
          autoComplete="off"
          maxLength={128}
          aria-describedby="tool-pagenum-format-help"
          value={pageNumbers.format ?? ''}
          placeholder={t('pageNumbers.formatHint')}
          onChange={(e) => patch({ format: e.target.value })}
          className={INPUT_CLASS}
        />
        <p id="tool-pagenum-format-help" className={HELP_TEXT_CLASS}>
          {t('pageNumbers.formatHelp')}
        </p>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label htmlFor="tool-pagenum-font-size" className={LABEL_CLASS}>
            {t('pageNumbers.fontSize')}
          </label>
          <input
            id="tool-pagenum-font-size"
            type="number"
            min={6}
            max={72}
            step={1}
            value={pageNumbers.fontSize ?? ''}
            placeholder="11"
            onChange={(e) => patch({ fontSize: clampOptionalFloat(e.target.value, 6, 72) })}
            className={INPUT_CLASS}
          />
        </div>
        <div>
          <label htmlFor="tool-pagenum-margin" className={LABEL_CLASS}>
            {t('pageNumbers.margin')}
          </label>
          <input
            id="tool-pagenum-margin"
            type="number"
            min={0}
            max={400}
            step={1}
            value={pageNumbers.margin ?? ''}
            placeholder="24"
            onChange={(e) => patch({ margin: clampOptionalFloat(e.target.value, 0, 400) })}
            className={INPUT_CLASS}
          />
        </div>
      </div>

      <ColorField
        id="tool-pagenum-color"
        label={t('pageNumbers.color')}
        pickerAriaLabel={t('pageNumbers.colorPicker')}
        value={pageNumbers.color}
        defaultHex={PDF_TOOL_DEFAULT_COLORS.pageNumbersText}
        onChange={(color) => patch({ color })}
      />

      <div>
        <label htmlFor="tool-pagenum-pages" className={LABEL_CLASS}>
          {t('pageNumbers.pages')}
        </label>
        <input
          id="tool-pagenum-pages"
          type="text"
          autoComplete="off"
          value={pageNumbers.pages ?? ''}
          placeholder={t('pageNumbers.pagesHint')}
          onChange={(e) => patch({ pages: e.target.value.trim() === '' ? undefined : e.target.value })}
          className={INPUT_CLASS}
        />
      </div>
    </section>
  );
}

type CropMode = 'margins' | 'box';

function hasBoxFields(crop: NonNullable<WebToolOptions['cropPdf']>): boolean {
  return crop.x !== undefined || crop.y !== undefined || crop.width !== undefined || crop.height !== undefined;
}

function hasMarginFields(crop: NonNullable<WebToolOptions['cropPdf']>): boolean {
  return crop.top !== undefined || crop.right !== undefined || crop.bottom !== undefined || crop.left !== undefined;
}

export function CropPdfSection({ options, onChange, t }: Readonly<SectionProps>) {
  const crop = options.cropPdf ?? {};
  const boxPresent = hasBoxFields(crop);
  const marginsPresent = hasMarginFields(crop);
  const [mode, setMode] = useState<CropMode>(() => (boxPresent ? 'box' : 'margins'));

  useEffect(() => {
    if (boxPresent && !marginsPresent) setMode('box');
    else if (marginsPresent && !boxPresent) setMode('margins');
  }, [boxPresent, marginsPresent]);

  const setMarginField = (key: 'top' | 'right' | 'bottom' | 'left', raw: string) => {
    const val = parseOptionalNumberInput(raw);
    const nextVal = val !== undefined && val >= 0 ? val : undefined;
    const { x: _x, y: _y, width: _w, height: _h, ...rest } = crop;
    onChange({ ...options, cropPdf: { ...rest, [key]: nextVal } });
  };

  const setBoxField = (key: 'x' | 'y' | 'width' | 'height', raw: string) => {
    const val = parseOptionalNumberInput(raw);
    const { top: _t, right: _r, bottom: _b, left: _l, ...rest } = crop;
    onChange({ ...options, cropPdf: { ...rest, [key]: val } });
  };

  const switchMode = (nextMode: CropMode) => {
    setMode(nextMode);
    const keptPages = crop.pages ? { pages: crop.pages } : {};
    if (nextMode === 'margins') {
      onChange({
        ...options,
        cropPdf: { top: 36, right: 36, bottom: 36, left: 36, ...keptPages },
      });
      return;
    }
    onChange({
      ...options,
      cropPdf: { x: 0, y: 0, width: 595, height: 842, ...keptPages },
    });
  };

  return (
    <section className="space-y-4">
      <fieldset className="space-y-1">
        <legend className={LABEL_CLASS}>{t('cropPdf.modeLabel')}</legend>
        <div className="flex flex-wrap gap-4">
          <label className={CHECKBOX_ROW_CLASS}>
            <input
              type="radio"
              name="tool-crop-pdf-mode"
              checked={mode === 'margins'}
              onChange={() => switchMode('margins')}
              className="size-4 accent-accent cursor-pointer"
            />
            <span>{t('cropPdf.modeMargins')}</span>
          </label>
          <label className={CHECKBOX_ROW_CLASS}>
            <input
              type="radio"
              name="tool-crop-pdf-mode"
              checked={mode === 'box'}
              onChange={() => switchMode('box')}
              className="size-4 accent-accent cursor-pointer"
            />
            <span>{t('cropPdf.modeBox')}</span>
          </label>
        </div>
      </fieldset>

      {mode === 'margins' ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label htmlFor="tool-crop-pdf-top" className={LABEL_CLASS}>{t('cropPdf.top')}</label>
            <input
              id="tool-crop-pdf-top"
              type="number"
              min={0}
              step={1}
              value={crop.top ?? ''}
              onChange={(e) => setMarginField('top', e.target.value)}
              className={INPUT_CLASS}
            />
          </div>
          <div>
            <label htmlFor="tool-crop-pdf-right" className={LABEL_CLASS}>{t('cropPdf.right')}</label>
            <input
              id="tool-crop-pdf-right"
              type="number"
              min={0}
              step={1}
              value={crop.right ?? ''}
              onChange={(e) => setMarginField('right', e.target.value)}
              className={INPUT_CLASS}
            />
          </div>
          <div>
            <label htmlFor="tool-crop-pdf-bottom" className={LABEL_CLASS}>{t('cropPdf.bottom')}</label>
            <input
              id="tool-crop-pdf-bottom"
              type="number"
              min={0}
              step={1}
              value={crop.bottom ?? ''}
              onChange={(e) => setMarginField('bottom', e.target.value)}
              className={INPUT_CLASS}
            />
          </div>
          <div>
            <label htmlFor="tool-crop-pdf-left" className={LABEL_CLASS}>{t('cropPdf.left')}</label>
            <input
              id="tool-crop-pdf-left"
              type="number"
              min={0}
              step={1}
              value={crop.left ?? ''}
              onChange={(e) => setMarginField('left', e.target.value)}
              className={INPUT_CLASS}
            />
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label htmlFor="tool-crop-pdf-x" className={LABEL_CLASS}>{t('cropPdf.x')}</label>
            <input
              id="tool-crop-pdf-x"
              type="number"
              step={1}
              value={crop.x ?? ''}
              onChange={(e) => setBoxField('x', e.target.value)}
              className={INPUT_CLASS}
            />
          </div>
          <div>
            <label htmlFor="tool-crop-pdf-y" className={LABEL_CLASS}>{t('cropPdf.y')}</label>
            <input
              id="tool-crop-pdf-y"
              type="number"
              step={1}
              value={crop.y ?? ''}
              onChange={(e) => setBoxField('y', e.target.value)}
              className={INPUT_CLASS}
            />
          </div>
          <div>
            <label htmlFor="tool-crop-pdf-width" className={LABEL_CLASS}>{t('cropPdf.width')}</label>
            <input
              id="tool-crop-pdf-width"
              type="number"
              min={1}
              step={1}
              value={crop.width ?? ''}
              onChange={(e) => setBoxField('width', e.target.value)}
              className={INPUT_CLASS}
            />
          </div>
          <div>
            <label htmlFor="tool-crop-pdf-height" className={LABEL_CLASS}>{t('cropPdf.height')}</label>
            <input
              id="tool-crop-pdf-height"
              type="number"
              min={1}
              step={1}
              value={crop.height ?? ''}
              onChange={(e) => setBoxField('height', e.target.value)}
              className={INPUT_CLASS}
            />
          </div>
        </div>
      )}

      <p className={HELP_TEXT_CLASS}>{t('cropPdf.unitsHelp')}</p>

      <div>
        <label htmlFor="tool-crop-pdf-pages" className={LABEL_CLASS}>{t('cropPdf.pages')}</label>
        <input
          id="tool-crop-pdf-pages"
          type="text"
          autoComplete="off"
          value={crop.pages ?? ''}
          placeholder={t('cropPdf.pagesHint')}
          onChange={(e) =>
            onChange({
              ...options,
              cropPdf: { ...crop, pages: e.target.value.trim() === '' ? undefined : e.target.value },
            })
          }
          className={INPUT_CLASS}
        />
      </div>
    </section>
  );
}

export function NupPdfSection({ options, onChange, t }: Readonly<SectionProps>) {
  const nup = options.nup ?? {};
  const patch = (next: Partial<NonNullable<WebToolOptions['nup']>>) =>
    onChange({ ...options, nup: { ...nup, ...next } });

  return (
    <section className="space-y-4">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label htmlFor="tool-nup-pages" className={LABEL_CLASS}>
            {t('nup.pagesPerSheet')}
          </label>
          <select
            id="tool-nup-pages"
            value={nup.pagesPerSheet ?? 2}
            onChange={(e) => patch({ pagesPerSheet: Number(e.target.value) as PdfNupCount })}
            className={SELECT_CLASS}
          >
            {NUP_COUNTS.map((count) => (
              <option key={count} value={count}>
                {t(`nup.pages${count}` as 'nup.pages2' | 'nup.pages4' | 'nup.pages6' | 'nup.pages9')}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="tool-nup-page-size" className={LABEL_CLASS}>
            {t('nup.pageSize')}
          </label>
          <select
            id="tool-nup-page-size"
            value={nup.pageSize ?? 'a4'}
            onChange={(e) => patch({ pageSize: e.target.value as PdfNupPageSize })}
            className={SELECT_CLASS}
          >
            {NUP_PAGE_SIZES.map((size) => (
              <option key={size} value={size}>
                {t(`nup.size.${size}` as 'nup.size.a4' | 'nup.size.letter')}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label htmlFor="tool-nup-orientation" className={LABEL_CLASS}>
            {t('nup.orientation')}
          </label>
          <select
            id="tool-nup-orientation"
            value={nup.orientation ?? 'auto'}
            onChange={(e) => patch({ orientation: e.target.value as PdfNupOrientation })}
            className={SELECT_CLASS}
          >
            {NUP_ORIENTATIONS.map((orient) => (
              <option key={orient} value={orient}>
                {t(`nup.orient.${orient}` as 'nup.orient.auto' | 'nup.orient.portrait' | 'nup.orient.landscape')}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="tool-nup-margin" className={LABEL_CLASS}>
            {t('nup.margin')}
          </label>
          <input
            id="tool-nup-margin"
            type="number"
            min={0}
            max={200}
            step={1}
            value={nup.margin ?? ''}
            placeholder="18"
            onChange={(e) => patch({ margin: clampOptionalFloat(e.target.value, 0, 200) })}
            className={INPUT_CLASS}
          />
        </div>
      </div>

      <label className={CHECKBOX_ROW_CLASS}>
        <input
          id="tool-nup-border"
          type="checkbox"
          checked={nup.border === true}
          onChange={(e) => patch({ border: e.target.checked })}
          className="size-4 accent-accent cursor-pointer"
        />
        <span className="select-none">{t('nup.border')}</span>
      </label>
    </section>
  );
}
