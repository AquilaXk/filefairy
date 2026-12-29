'use client';

import React from 'react';
import { useLocale, useTranslations } from '#intl';
import Header from '@/components/Header';
import { PairHero, QueueHeader } from '@/components/Hero';
import { MAIN_FILE_INPUT_ID } from '@/components/hero/useHeroUpload';
import ConversionQueue from '@/components/ConversionQueue';
import Footer from '@/components/Footer';
import { CLIENT_FORMAT_REGISTRY, CLIENT_REGISTRY_STATS } from '@/lib/registry-client';
import { otherFormats } from '@/lib/format-aliases';
import { offersConversion, type ParsedSlug } from '@/lib/slug-parser';
import { PAGE_TOOL_SLUGS } from '@/lib/slug-info-pages';
import type { WebTool } from '@/lib/tools/tool-names';
import ToolPageView from '@/components/tools/ToolPageView';
import WebsiteCapturePageView from '@/components/capture/WebsiteCapturePageView';
import type { HeroOperation } from '@/components/hero/useHeroUpload';
import { useClientQueue } from '@/hooks/useClientQueue';
import { localizeSlugCopy } from '@/components/converter/slug-copy';
import { FormatCards } from '@/components/converter/FormatCards';
import { CategoryConverters, FormatCrossLinks } from '@/components/converter/FormatCrossLinks';
import { ConverterInfoPage } from '@/components/converter/ConverterInfoPage';

/** The operation a page does instead of converting, whose upload card is worded for it. */
function operationOf(kind: ParsedSlug['copy']['kind']): HeroOperation | undefined {
  return kind === 'merge' || kind === 'compress' || kind === 'ocr' || kind === 'pdfa' || Object.hasOwn(PAGE_TOOL_SLUGS, kind) ? (kind as HeroOperation) : undefined;
}

/** The tool a page runs on the server in one request, with the files it takes; a page that converts file by file has none. */
function toolOf(kind: ParsedSlug['copy']['kind']): WebTool | undefined {
  switch (kind) {
    case 'merge':
      return 'merge';
    case 'archiveCreate':
      return 'archive-create';
    case 'archiveExtract':
      return 'archive-extract';
    case 'splitPdf':
      return 'split';
    case 'rotatePdf':
      return 'rotate';
    case 'protectPdf':
      return 'protect';
    case 'unlockPdf':
      return 'unlock';
    case 'watermarkPdf':
      return 'watermark';
    case 'watermarkImage':
      return 'watermark-image';
    case 'watermarkVideo':
      return 'watermark-video';
    case 'extractPdfPages':
      return 'extract-pages';
    case 'deletePdfPages':
      return 'delete-pages';
    case 'reorderPdfPages':
      return 'reorder-pages';
    case 'signPdf':
      return 'sign-pdf';
    case 'redactPdf':
      return 'redact-pdf';
    case 'editMetadata':
      return 'edit-metadata';
    case 'createThumbnail':
      return 'create-thumbnail';
    case 'mediaPackage':
      return 'media-package';
    case 'resizeImage':
      return 'resize-image';
    case 'cropImage':
      return 'crop-image';
    case 'removeExif':
      return 'remove-exif';
    case 'trimVideo':
      return 'trim-video';
    case 'trimAudio':
      return 'trim-audio';
    case 'extractAudio':
      return 'extract-audio';
    default:
      return undefined;
  }
}

/** Server-computed converter page metadata passed from the page server component to avoid redundant client scans. */
export interface ConverterPageServerMeta {
  totalFormatCount: number;
  convertFromTargets: string[];
  convertToSources: string[];
  categoryFormatIds?: string[];
}

/** A converter, tool or information page, as the server's page parsed its slug; `dailyLimit` is the anonymous daily allowance the server enforces, read on the server. */
export default function ConverterPageView({
  parsed,
  dailyLimit,
  serverMeta,
}: Readonly<{ parsed: ParsedSlug; dailyLimit: number; serverMeta?: ConverterPageServerMeta }>) {
  const tool = toolOf(parsed.copy.kind);
  const locale = useLocale();
  const copy = localizeSlugCopy(useTranslations('slugPages'), parsed, locale);
  if (tool) return <ToolPageView tool={tool} operation={operationOf(parsed.copy.kind) as HeroOperation} title={copy.title} description={copy.description} dailyLimit={dailyLimit} />;
  if (parsed.copy.kind === 'saveWebsiteAsPdf' || parsed.copy.kind === 'websiteScreenshot') {
    return (
      <WebsiteCapturePageView
        key={parsed.targetFormat}
        targetFormat={parsed.targetFormat as 'pdf' | 'png' | 'jpg'}
        title={copy.title}
        description={copy.description}
        dailyLimit={dailyLimit}
      />
    );
  }
  return <ConversionPageView parsed={parsed} dailyLimit={dailyLimit} serverMeta={serverMeta} />;
}

function ConversionPageView({
  parsed,
  dailyLimit,
  serverMeta,
}: Readonly<{ parsed: ParsedSlug; dailyLimit: number; serverMeta?: ConverterPageServerMeta }>) {
  const locale = useLocale();
  const tSlug = useTranslations('slugPages');
  const copy = localizeSlugCopy(tSlug, parsed, locale);
  const totalFormatCount = serverMeta?.totalFormatCount ?? CLIENT_REGISTRY_STATS.formatCount;

  const bundlePrefix = `filefairy_${parsed.sourceFormat}_to_${parsed.targetFormat || 'files'}`;
  const operation = operationOf(parsed.copy.kind);

  const {
    queue,
    isConverting,
    zipError,
    clearZipError: dismissZipError,
    handleFilesSelected,
    handleRemoveItem,
    handleClearAll,
    handleUpdateTargetFormat,
    handleUpdateAllTargets,
    handleUpdateOptions,
    handleConvertAll,
    handleDownloadAllZip,
  } = useClientQueue({ bundlePrefix, operation });
  const fixedTarget = parsed.targetFormat && parsed.targetFormat.toLowerCase() !== 'any' ? parsed.targetFormat.toLowerCase() : undefined;
  const queueTarget = queue[0]?.targetFormat || fixedTarget;

  const srcKey = parsed.sourceFormat.toLowerCase();
  const tgtKey = parsed.targetFormat.toLowerCase();
  const isPair = parsed.copy.kind !== 'format' && tgtKey !== 'any' && tgtKey !== srcKey;
  const isCategorySlug = parsed.copy.kind === 'format' && parsed.copy.name.kind === 'category';
  const targetForReverse = tgtKey !== 'any' ? tgtKey : srcKey;

  const sourceFormatRegistry = CLIENT_FORMAT_REGISTRY[srcKey];
  const convertFromTargets = React.useMemo(
    () =>
      serverMeta?.convertFromTargets ??
      (parsed.isInfoPage || !sourceFormatRegistry ? [] : otherFormats(sourceFormatRegistry.targetFormats, [srcKey])),
    [serverMeta?.convertFromTargets, parsed.isInfoPage, sourceFormatRegistry, srcKey]
  );

  const convertToSources = React.useMemo(
    () =>
      serverMeta?.convertToSources ??
      (parsed.isInfoPage
        ? []
        : otherFormats(
            Object.keys(CLIENT_FORMAT_REGISTRY).filter((key) => offersConversion(key, targetForReverse)),
            [targetForReverse]
          )),
    [serverMeta?.convertToSources, parsed.isInfoPage, targetForReverse]
  );

  if (parsed.isInfoPage) {
    return <ConverterInfoPage parsed={parsed} copy={copy} totalFormatCount={totalFormatCount} dailyLimit={dailyLimit} />;
  }

  // A converter page shows its title alone (QA 2026-11-08: visitors found the "converts X to Y, also to Z" sentence noise); the
  // sentence stays the page's meta description. Tool pages keep theirs, since it says what the tool does with the files.
  const visibleIntro = parsed.copy.kind === 'pair' || parsed.copy.kind === 'format' ? undefined : copy.description;
  return (
    <div className="flex flex-col min-h-screen">
      <Header />

      <main id="main-content" className="flex-1">
        {queue.length > 0 ? (
          <QueueHeader
            onFilesSelected={handleFilesSelected}
            sourceFormat={queue[0].sourceFormat}
            targetFormat={queueTarget}
            pageTitle={copy.title}
            pageDescription={visibleIntro}
          />
        ) : (
          <PairHero
            onFilesSelected={handleFilesSelected}
            dailyLimit={dailyLimit}
            targetFormat={fixedTarget}
            title={copy.title}
            description={visibleIntro}
            operation={operation}
          />
        )}

        {queue.length > 0 ? (
          <ConversionQueue
            items={queue}
            onRemoveItem={handleRemoveItem}
            onClearAll={handleClearAll}
            onUpdateTargetFormat={handleUpdateTargetFormat}
            onUpdateAllTargets={handleUpdateAllTargets}
            onUpdateOptions={handleUpdateOptions}
            onConvertAll={() => {
              void handleConvertAll();
            }}
            onAddMoreFiles={() => {
              const input = document.getElementById(MAIN_FILE_INPUT_ID) as HTMLInputElement | null;
              if (input) input.click();
            }}
            onImportFile={(file) => handleFilesSelected([file], queueTarget)}
            onDownloadAllZip={() => {
              void handleDownloadAllZip();
            }}
            isConverting={isConverting}
            operation={operation}
            zipError={zipError}
            onDismissZipError={dismissZipError}
          />
        ) : (
          <>
            {!isCategorySlug && <FormatCards ids={isPair ? [srcKey, tgtKey] : [srcKey]} />}

            {parsed.copy.kind === 'format' && parsed.copy.name.kind === 'category' && (
              <CategoryConverters category={parsed.copy.name.id} formatIds={serverMeta?.categoryFormatIds} />
            )}
            {parsed.copy.kind === 'format' && parsed.copy.name.kind !== 'category' && (
              <FormatCrossLinks format={parsed.sourceFormat} targets={convertFromTargets} sources={convertToSources} />
            )}
          </>
        )}
      </main>

      <Footer />
    </div>
  );
}
