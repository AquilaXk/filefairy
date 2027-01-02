import { OFFICE_STAGE, PAGE_LOOP_STAGE, sizedStageTimeoutMs, stageTimeoutMs } from '../lib/conversions/job-time';
import { pageLoopBudget, type PageLoopBudget } from './page-loop-budget';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ZipArchive } from '../lib/archive/zip-archive';
import {
  ConversionOptions, ConversionResult, ConversionFailedError, ArchiveEncryptionUnavailableError, ArchiveNotEncryptedError,
  UnsupportedOptionError, EngineUnavailableError, InvalidPageRangeError, isTypedRefusal, ComplexScriptRequiresNativeEngineError,
  MediaPackagingOptions, UnsupportedTargetError, RawDecodeError, UnsupportedRawCompressionError, InvalidRawSensorError,
  RawEngineRequiredError, PdfPasswordRequiredError, PayloadLimitError,
} from '../lib/types';
import { convertFile, convertImage } from '../lib/conversions';
import { wantsPngOptimiser, withOptimisedPng } from '../lib/conversions/png-optimise';
import { wordsPastEdgeOfOfficePdf } from './office-pdf-page-edge';
import { assertDrawingPackage, assertLegacyCompoundFileReadable, assertOfficeEmbeddedImagesWithinLimit, officeInputWithoutMacros } from './office-input-checks';
import { BIFF8_TARGET, asUnreadableDocument, convertBridgedTarget, convertMarkupPageImages, convertThroughInterchange, convertXlsTarget, interchangeFor, retryRefusedLegacyDocument, withEmbeddedWorkbookRetry, withFlatOdfEmbeddedObjectRetry, withLegacyOfficeRecovery, withMemoryRefusal, withMetafileFrame, withMetafileInk, withOfficePageChainLimits, withWordAnchoredLayoutRetry, type OfficeSuiteRouteDeps } from './office-suite-route';
import { writeEpsPages } from './postscript-page-limit';
import { RAW_CAMERA_FORMATS } from '../lib/conversions/raw-formats';
import { isMediaRoutePair } from '../lib/conversions/route-formats';
import {
  ARCHIVE_EXTRACT_FORMATS, ARCHIVE_TARGET_FORMATS, ENCODED_RASTER_TARGETS, FIXED_PAGE_SOURCES, HTML_TARGET, ILLUSTRATOR_FORMAT, POPPLER_IMAGE_FORMATS,
  POSTSCRIPT_TARGETS, PDF_SOURCE_FORMAT, RAW_PACKAGING_TARGETS, IN_PROCESS_RAW_SENSOR_FORMATS, SVG_FORMAT, isPdfChainTarget, isPdfSourceFormat, isSvgRouteSource,
} from './native-route-formats';
import { planNativeRoutes } from './native-route-plan';
import { FORMAT_REGISTRY } from '../lib/registry';
import { reportConversionWarning, withConversionWarnings } from '../lib/conversions/conversion-warnings';
import { findBrcmTrailer } from '../lib/conversions/raw-brcm';
import { isX3f } from '../lib/conversions/raw-x3f';
import { decodeRawInThread } from './raw-decode-host';
import { encode16BitTiff } from '../lib/conversions/raw-hdr';
import { isSvgPageTarget, officeMetafileRun, pageRasterRun, withSvgPageEncoder } from './svg-page-encoders';
import { isCalibreOnlyPair } from '../lib/conversions/calibre-ebook-targets';
import { isPandocPair } from '../lib/conversions/pandoc-pairs';
import { runWithImageFetchSession } from '../lib/conversions/html-image-fetch';
import { assertConversionOptionsObject } from '../lib/conversions/options-guard';
import { assertNotSpoofedFile, assertNotSpoofedFilePath } from '../lib/security/file-guard';
import { readSandboxOutput, readSandboxOutputFiles, readSandboxOutputIfPresent, sandboxOutputSize } from '../lib/security/sandbox-output';
import { boundPageImages, pageEntryName, pagesToDraw, resolvePageIntervals, safeOutputStem } from '../lib/conversions/page-range';
import { pagesOfIntervals, type PageInterval } from '../lib/conversions/page-intervals';
import {
  buildFfmpegArguments, buildHlsDashArguments, buildTwoPassArguments, isTwoPassRequested,
  probePackagingSource, probeHardwareAcceleration, resolveEffectiveMediaTarget, usesHardwareVideoEncoder, HardwareAccelerationCapabilities,
} from '../lib/conversions/media-ffmpeg-args';
import {
  probeMediaDuration,
  computeMediaTimeoutMs,
  computePackagingTimeoutMs,
  plannedRungCount,
  DEFAULT_MEDIA_TIER_MAX_MS,
  assertMediaImageFileWithinLimit, isEncodedImageMediaSource,
} from '../lib/conversions/media';
import { describeAudioProcessing, measureLoudnessStage } from '../lib/conversions/media-audio-run';
import { describeDroppedStreams } from '../lib/conversions/media-dropped-streams';
import { assertOutputWritten } from '../lib/conversions/media-empty-output';
import { runFfmpegClassified, runFfmpegTranscode } from '../lib/conversions/media-ffmpeg-run';
import { mediaReadDirs, openMediaInput } from '../lib/conversions/media-process';
import { runTwoPass, TWO_PASS_LOG_PREFIX, twoPassBudgetMs } from '../lib/conversions/media-two-pass';
import { resolvePdfAConformance } from '../lib/conversions/pdf-export-options';
import {
  libreOfficeSandboxPipeScope, rethrowSandboxUnavailable, SandboxedMemoryLimitError,
  SandboxedProcessError, SandboxedTimeoutError, SandboxedBufferLimitError,
} from './sandbox';
import { launchSandboxedBinary } from '../lib/security/sandbox-launcher';
import { convertPostScript, type PostScriptJob } from './postscript-render';
import { convertDjvu } from './djvu-render';
import { convertXps, type XpsJob } from './xps-render';
import { convertWithCalibre, retryRefusedEbookWithCalibre } from './ebook-calibre';
import { convertWithPandoc } from './pandoc-route';
import { convertSubtitle, isSubtitlePair } from './subtitle-route';
import { renderSvgAsPdf, svgTextOfSource } from './svg-render';
import { HTML_FORMAT, HTML_SOURCES, planTextPdfRoute } from './text-pdf-route';
import type { WorkerConversionResult, WorkerEngineOptions, WorkerVfsPayload } from './worker-types';
import { illustratorRouteFormat } from './illustrator-route';
import { createBufferConversionResult, createConversionResult, findOfficeOutput, getMimeType, handOffOutput, inProcessOutputPath, internalFallbackResult, preserveOutput, resolveInputContext, resolveOfficeInputContext, wantsOutputOnDisk, withPageNumbers, withSandboxDir, writeOutputSegments, readRawInputBuffer } from './worker-output';
import { DIRECT_RENDER_BATCH_PAGES, POPPLER_MAX_FILE_SIZE, POPPLER_MEMORY_LIMIT_MB, assertPdfBmpOutputWithinLimit, assertRasterOutputWithinLimit, ppmBatchPages, renderPngBatch, renderScratchPngBatch, resolvePdfRasterDpi, runBounded, runPdfinfo, runPdftoppm, selectsPages, splitIntoBatches, withPageRenderLanes, type PageBatch } from './poppler-ppm';
import { buildPdftotextArgs, popplerTextPages } from './poppler-text';
import { PDF_PASSWORD_REJECTED_MESSAGE, isPasswordHandlingUnavailable, isUnservedPasswordRequest, toPopplerDamageSignal, toPopplerOutputLimitError, toPopplerPasswordError, withDecryptedPdf } from './pdf-decrypt';
import { InputPixelLimitError } from '../lib/conversions/image-input-limits';
import { checkOpenedPdfRasterPageBudget } from '../lib/conversions/pdf-access';
import { PdfStructureError } from '../lib/conversions/pdf-document';
import { loadPdfLibDocument } from '../lib/conversions/pdf-lib-load';
import { inspectPdfEncryption } from '../lib/conversions/pdf-encryption';
import { sanitizeSvgDocument } from '../lib/security/svg-sanitizer';
import { normalizeSvgForRendering } from '../lib/conversions/svg-render-normalize';
import {
  RAW_DECODE_MAX_OUTPUT_BYTES, assertCompleteDecodedImage, assertDecodedRawWhole, assertRawSensorPixels, assertWithinPixelCap,
  developedRawPicture, readDecodedTiffLayout,
} from './raw-decoded-tiff';
import { dataCorruptedWarning, decoderWarningOffset, recordDecoderOutput } from './raw-decoder-report';
import {
  RAW_DECODE_DEFAULT_TIMEOUT_MS, RAW_DECODE_MAX_TIMEOUT_MS, RAW_DECODE_MEMORY_LIMIT_MB, RAW_DECODE_UNRECOGNIZED_PATTERN, rawDecodeEnvFor, rawDecodeFlagsFor, rawDecoderFor, decodeWithSnapshotFallback,
} from './raw-decode-settings';
import { extractNikonScannerRgbPicture } from './raw-nikon-scanner-nef';
import { ARCHIVE_SECURITY_LIMITS, SEVEN_ZIP_BINARY_CANDIDATES } from '../lib/conversions/archive';
import { sanitizeLeafFilename } from '../lib/conversions/archive-extraction-safety';
import { withExtractionNotes } from '../lib/conversions/archive-alternate-streams';
import { planNativeArchiveRoute, type NativeArchiveRoute } from '../lib/conversions/archive-stream-route';
import { extractSourceArchive } from './archive-source-extraction';
import { rarToTar, tarToBzip2, tarToGzip, tarToZip, zipToTar } from '../lib/conversions/archive-repack';
import { tarPlanFor } from '../lib/conversions/archive-single-stream';
import { writeDeflatedZipFile, type ZipFile } from '../lib/conversions/zip-writer';
import { sevenZipToTar, stageTarForSevenZip, streamToTar, type ArchiveSource, type StagedTar, type StreamedArchive } from '../lib/conversions/archive-stream';
import {
  SEVEN_ZIP_ASK_PASSWORD_SWITCH, MAX_ENCRYPTION_LISTING_BYTES, archiveFailureStderr, assertArchivePasswordSafe,
  assertListingShowsEncryption, assertEncryptedArchiveInputWithinLimits, assertZipPasswordSupported,
  sevenZipCreatePasswordInput, sevenZipEncryptionCheckInput, walkArchiveTreePaths,
} from '../lib/conversions/archive-password';
import { resolveArchiveCompressionLevel } from '../lib/conversions/archive-compression-level';
import { runWithDirectoryGrowthWatch } from './directory-growth-watch';
import { LIBREOFFICE_ADDRESS_SPACE_BYTES, LIBREOFFICE_MAX_FILE_SIZE, LIBREOFFICE_MEMORY_LIMIT_MB, LIBREOFFICE_POOL_ENGINE_NAME, LibreOfficePoolManager, LibreOfficePoolTimeoutError, libreOfficeDiskBudgetBytes, officeInputBytes, resolveLibreOfficeFilter, standaloneProfileArguments } from './libreoffice-pool';
import { CustomFontError, stageCustomFonts, type StagedCustomFonts } from '../lib/conversions/custom-fonts';
import { renderHtmlToPdfWithChromium } from '../lib/capture/website-capture';
import { BUILT_IN_ENGINE, engineAllowsRoute, type EngineId } from '../lib/conversions/engine-ids';
import { activeBinaryOverride } from '../lib/runtime/binary-overrides';

export { EngineUnavailableError, InvalidPageRangeError, ComplexScriptRequiresNativeEngineError, safeOutputStem };

export type { WorkerVfsPayload, WorkerEngineOptions, WorkerConversionResult } from './worker-types';

import { discardPersistedOutput, probeNativeEngines, resetNativeBinaryCache, resolveBinaryFor, resolveNativeBinary, validateFormat, type NativeBinaryName } from './engines-binary';
import { convertWithNative7z } from './engines-archive';
import { convertWithNativePoppler, countPagesOfReadablePdf, executePopplerRender, getPdfPageCount, loadPdfInputBuffer, resolveRequestedPages } from './engines-poppler';
export { probeNativeEngines, resetNativeBinaryCache, resolveNativeBinary, type NativeBinaryName } from './engines-binary';
export { convertWithNative7z } from './engines-archive';
export { convertWithNativePoppler, countPagesOfReadablePdf, getPdfPageCount } from './engines-poppler';

/**
 * Shared pool of pre-warmed LibreOffice worker slots.
 */
const sofficeResolvedPath = resolveBinaryFor('soffice');
export const libreOfficePool = new LibreOfficePoolManager({
  sofficePath: sofficeResolvedPath,
  enabled: sofficeResolvedPath !== null,
});

export function getLibreOfficePool(): LibreOfficePoolManager {
  return libreOfficePool;
}

/**
 * Asserts fail-closed that magic bytes match declared format using zero-heap header sniffing.
 */
export function assertNotSpoofedFileVfs(
  input: Buffer | Uint8Array | WorkerVfsPayload,
  declaredExt: string,
  filename?: string
): void {
  if (Buffer.isBuffer(input) || input instanceof Uint8Array) {
    assertNotSpoofedFile(input, declaredExt, filename);
    return;
  }
  if (typeof input === 'object' && input !== null) {
    if (input.inputBuffer !== undefined) {
      assertNotSpoofedFile(input.inputBuffer, declaredExt, filename);
      return;
    }
    if (input.inputPath) {
      assertNotSpoofedFilePath(input.inputPath, declaredExt, filename);
      return;
    }
  }
  throw new Error('VFS payload contains no valid inputBuffer or inputPath to verify. Operation failed closed.');
}

/**
 * Converts an Office document using headless LibreOffice in an isolated sandbox. Runs in a pre-warmed pool slot when enabled
 * (own profile, recycled every N jobs), failing closed without unpooled fallback; standalone sandbox runs only when disabled or keeping Excel objects.
 */
async function runHeadlessOffice(
  input: Buffer | WorkerVfsPayload,
  sourceFormat: string,
  targetFormat: string,
  options: WorkerEngineOptions = {},
  originalFilename = 'file'
): Promise<WorkerConversionResult | null> {
  const src = validateFormat(sourceFormat);
  const tgt = validateFormat(targetFormat);
  const filterSpec = resolveLibreOfficeFilter(tgt, src, options);
  const sofficeBin = resolveBinaryFor('soffice');
  if (!sofficeBin) {
    libreOfficePool.setSofficePath(null);
    if (options.throwOnUnavailable) {
      throw new EngineUnavailableError('soffice', 'LibreOffice binary is not installed or not in PATH');
    }
    return null;
  }

  assertLegacyCompoundFileReadable(input, src);
  // Every run of the office suite, whichever route asks for it, opens the package without its macros.
  input = await officeInputWithoutMacros(input);
  await assertOfficeEmbeddedImagesWithinLimit(input).catch((err: unknown) => { throw asUnreadableDocument(err, src); });
  const versionPinned = activeBinaryOverride('SOFFICE_PATH') !== undefined;
  if (!versionPinned) libreOfficePool.setSofficePath(sofficeBin);

  if (!versionPinned && libreOfficePool.isEnabled() && !options.keepEmbeddedExcelObjects && !options.allowFlatOdfEmbeddedObjects) {
    try {
      return await libreOfficePool.convert(input, src, tgt, options, originalFilename);
    } catch (poolErr) {
      rethrowSandboxUnavailable(poolErr);
      if (
        options.signal?.aborted ||
        poolErr instanceof CustomFontError ||
        poolErr instanceof SandboxedMemoryLimitError ||
        poolErr instanceof SandboxedTimeoutError
      ) {
        throw poolErr;
      }
      if (poolErr instanceof LibreOfficePoolTimeoutError) {
        if (options.throwOnUnavailable) throw new EngineUnavailableError(LIBREOFFICE_POOL_ENGINE_NAME, poolErr.message);
        return null;
      }
      if (options.throwOnUnavailable) throw poolErr;
      return null;
    }
  }

  const baseName = safeOutputStem(originalFilename);
  const startTime = Date.now();

  try {
    return await withSandboxDir('easyconvert-office-', async (tempDir) => {
      let stagedFonts: StagedCustomFonts | null = null;
      try {
        if (options.customFonts && options.customFonts.length > 0) {
          stagedFonts = await stageCustomFonts(options.customFonts, {
            cacheDir: path.join(tempDir, 'fc-cache'),
          });
        }
        const { inputPath } = resolveOfficeInputContext(input, src, tempDir);
        const timeout = sizedStageTimeoutMs(options, officeInputBytes(inputPath), OFFICE_STAGE);
        const maxBuffer = Math.min(options.maxBufferBytes || 100 * 1024 * 1024, 500 * 1024 * 1024);
        const diskLimit = libreOfficeDiskBudgetBytes(officeInputBytes(inputPath)), pipeScope = libreOfficeSandboxPipeScope(tempDir);
        await runWithDirectoryGrowthWatch(
          { root: tempDir, limits: { maxBytes: diskLimit, maxEntries: ARCHIVE_SECURITY_LIMITS.MAX_FILES }, label: 'LibreOffice', callerSignal: options.signal },
          (watchSignal) =>
            launchSandboxedBinary(
              sofficeBin,
              ['--headless', '--norestore', '--nofirststartwizard', '--nologo', ...standaloneProfileArguments(tempDir, options, src, inputPath), '--convert-to', filterSpec, '--outdir', tempDir, inputPath],
              {
                cwd: tempDir, workDir: tempDir,
                readDirs: [fs.realpathSync(inputPath), ...pipeScope.readDirs, ...(stagedFonts ? [stagedFonts.fontsDir] : [])],
                timeoutMs: timeout, maxBuffer, maxFileSize: LIBREOFFICE_MAX_FILE_SIZE, memoryLimitMb: LIBREOFFICE_MEMORY_LIMIT_MB,
                rlimits: { asBytes: LIBREOFFICE_ADDRESS_SPACE_BYTES },
                env: {
                  HOME: tempDir,
                  SAL_USE_VCLPLUGIN: 'svp',
                  ...pipeScope.env,
                  ...(stagedFonts ? { FONTCONFIG_FILE: stagedFonts.fontconfigFile } : {}),
                },
                networkIsolated: true, signal: watchSignal, expectedOutputBytes: 0, autoStart: false,
              }
            )
        );
        const tempOutputPath = findOfficeOutput(tempDir);
        if (tempOutputPath === undefined) throw new Error(`LibreOffice execution completed without producing expected output file for target format "${tgt}"`);
        const vfsPayload = Buffer.isBuffer(input) ? undefined : input;
        const persistedPath = preserveOutput(tempOutputPath, tgt, options, vfsPayload);
        return createConversionResult(
          persistedPath,
          tgt,
          baseName,
          'native-soffice',
          Date.now() - startTime
        );
      } finally {
        await stagedFonts?.cleanup().catch(() => undefined);
      }
    });
  } catch (err) {
    if (err instanceof CustomFontError) {
      throw err;
    }
    if (options.throwOnUnavailable) {
      throw err;
    }
    // A missing sandbox is not a missing tool: it is never reported as "nothing converted".
    rethrowSandboxUnavailable(err);
    return null;
  }
}
export const convertWithHeadlessOffice = withMemoryRefusal(withMetafileInk(withMetafileFrame(withLegacyOfficeRecovery(withFlatOdfEmbeddedObjectRetry(withEmbeddedWorkbookRetry(withWordAnchoredLayoutRetry(runHeadlessOffice))))), () => resolveBinaryFor('pdftoppm'), discardPersistedOutput));

/**
 * Transcodes media using native FFmpeg with strict argument boundaries.
 */
export async function convertWithNativeFfmpeg(
  input: Buffer | WorkerVfsPayload,
  sourceFormat: string,
  targetFormat: string,
  options: WorkerEngineOptions = {},
  originalFilename = 'file'
): Promise<WorkerConversionResult | null> {
  const src = validateFormat(sourceFormat);
  const tgt = validateFormat(targetFormat);
  const ffmpegBin = resolveBinaryFor('ffmpeg');
  if (!ffmpegBin) {
    if (options.throwOnUnavailable) {
      throw new EngineUnavailableError('ffmpeg', 'FFmpeg binary is not installed or not in PATH');
    }
    return null;
  }

  const baseName = safeOutputStem(originalFilename);
  const startTime = Date.now();

  try {
    return await withSandboxDir('easyconvert-ffmpeg-', async (tempDir) => {
      const { inputPath } = resolveInputContext(input, src, tempDir);
      if (isEncodedImageMediaSource(src)) await assertMediaImageFileWithinLimit(inputPath);
      const media = openMediaInput(inputPath, src);
      const effectiveTgt = resolveEffectiveMediaTarget(tgt, options);
      const tempOutputPath = path.join(tempDir, `output.${effectiveTgt}`);

      const durationSeconds = await probeMediaDuration(media, options, ffmpegBin, options.signal);
      const timeout = computeMediaTimeoutMs(durationSeconds, stageTimeoutMs(options, DEFAULT_MEDIA_TIER_MAX_MS));
      const maxBuffer = Math.min(options.maxBufferBytes || 200 * 1024 * 1024, 500 * 1024 * 1024);
      if (options.thumbnail?.at && options.thumbnail.at.length > 1) {
        const parts: { filename: string; buffer: Buffer }[] = [];
        let firstValidOutputPath: string | undefined;
        for (let i = 0; i < options.thumbnail.at.length; i++) {
          const ts = options.thumbnail.at[i];
          const partOut = path.join(tempDir, `output_${i}.${effectiveTgt}`);
          const partArgs = await buildFfmpegArguments(media, partOut, effectiveTgt, options, ffmpegBin, { overrideTimestamp: ts });
          await runFfmpegClassified(ffmpegBin, partArgs, { cwd: tempDir, workDir: tempDir, readDirs: [inputPath], timeoutMs: timeout, maxBuffer, signal: options.signal });
          const partBytes = readSandboxOutputIfPresent(partOut);
          if (partBytes !== null && partBytes.length > 0) {
            firstValidOutputPath ??= partOut;
            parts.push({ filename: `${baseName}_thumb_${i + 1}.${effectiveTgt}`, buffer: partBytes });
          }
        }
        if (parts.length === 0 || !firstValidOutputPath) {
          throw new ConversionFailedError('FFmpeg thumbnail extraction produced no frames for the requested timestamps.');
        }
        const firstPersisted = preserveOutput(firstValidOutputPath, effectiveTgt, options, Buffer.isBuffer(input) ? undefined : input);
        const res = createConversionResult(firstPersisted, effectiveTgt, baseName, 'native-ffmpeg', Date.now() - startTime);
        res.parts = parts;
        return res;
      }

      const isPackaging = Boolean(options.packaging) || tgt === 'hls' || tgt === 'dash';
      if (isPackaging) {
        const packaging: MediaPackagingOptions = options.packaging || {
          format: (tgt === 'dash' ? 'dash' : 'hls'),
        };
        const outputDir = path.join(tempDir, 'packaged');
        fs.mkdirSync(outputDir, { recursive: true });

        const source = await probePackagingSource(media, ffmpegBin);
        const args = await buildHlsDashArguments(media, outputDir, packaging, ffmpegBin, source);
        await runFfmpegClassified(ffmpegBin, args, {
          cwd: outputDir, workDir: tempDir, readDirs: [inputPath],
          timeoutMs: computePackagingTimeoutMs(
            source.geometry.durationSec,
            plannedRungCount(packaging, source),
            stageTimeoutMs(options, DEFAULT_MEDIA_TIER_MAX_MS)
          ),
          maxBuffer,
          signal: options.signal,
        });

        const outputFiles = fs.readdirSync(outputDir);
        if (outputFiles.length === 0) {
          throw new Error(`FFmpeg packaging failed: no files produced in ${outputDir}`);
        }

        const parts: { filename: string; buffer: Buffer }[] = [];
        for (const file of readSandboxOutputFiles(outputDir, outputFiles)) {
          parts.push({ filename: file.name, buffer: file.bytes });
        }

        const tempZipPath = path.join(tempDir, 'packaged-output.zip');
        await writeDeflatedZipFile(tempZipPath, parts.map((part) => ({ name: part.filename, data: part.buffer })));

        const vfsPayload = Buffer.isBuffer(input) ? undefined : input;
        const persistedPath = preserveOutput(tempZipPath, 'zip', options, vfsPayload);

        const res = createConversionResult(
          persistedPath,
          'zip',
          `${baseName}-${packaging.format}`,
          'native-ffmpeg',
          Date.now() - startTime
        );
        res.parts = parts;
        return res;
      }

      const runFfmpegWith = (ffmpegArgs: string[], limitMs: number) =>
        runFfmpegTranscode(ffmpegBin, ffmpegArgs, { cwd: tempDir, workDir: tempDir, readDirs: mediaReadDirs(inputPath, options), timeoutMs: limitMs, maxBuffer, signal: options.signal });
      const runTranscode = (ffmpegArgs: string[]) => runFfmpegWith(ffmpegArgs, timeout);
      // A loudness request measures first (cheap: audio only), so the encode applies real numbers.
      const loudnessStage = await measureLoudnessStage({ input: media, tgt, options, ffmpegBin, run: runTranscode });

      if (isTwoPassRequested(options)) {
        // The pass logs go to the job's sandbox directory (the working directory), which is removed with it.
        const passes = await buildTwoPassArguments(media, tempOutputPath, effectiveTgt, options, ffmpegBin, { logPrefix: TWO_PASS_LOG_PREFIX, loudnessStage });
        await runTwoPass(passes, twoPassBudgetMs(timeout), runFfmpegWith);
      } else {
        const args = await buildFfmpegArguments(media, tempOutputPath, effectiveTgt, options, ffmpegBin, { loudnessStage });
        try {
          await runTranscode(args);
        } catch (err) {
          // A hardware encoder that passed the capability probe can still fail at runtime (device lost,
          // driver error). Retry exactly once in software; a failed retry reports the original error,
          // and a cancelled job is never retried.
          const hardwareEncoderFailed = err instanceof SandboxedProcessError && usesHardwareVideoEncoder(args);
          if (!hardwareEncoderFailed || options.signal?.aborted) {
            throw err;
          }
          const softwareArgs = await buildFfmpegArguments(
            media, tempOutputPath, effectiveTgt, { ...options, disableHwaccel: true }, ffmpegBin, { loudnessStage }
          );
          try {
            await runTranscode(softwareArgs);
          } catch {
            throw err;
          }
        }
      }

      await assertOutputWritten(tempOutputPath, media, ffmpegBin, effectiveTgt, Boolean(options.thumbnail));

      const vfsPayload = Buffer.isBuffer(input) ? undefined : input;
      const persistedPath = await handOffOutput(tempOutputPath, effectiveTgt, options, vfsPayload);

      const transcoded = createConversionResult(
        persistedPath,
        effectiveTgt,
        baseName,
        'native-ffmpeg',
        Date.now() - startTime
      );
      transcoded.metadata = {
        ...describeAudioProcessing(options, ffmpegBin, loudnessStage),
        ...(await describeDroppedStreams(media, effectiveTgt, options, ffmpegBin)),
      };
      return transcoded;
    });
  } catch (err) {
    if (err instanceof SandboxedProcessError && err.constructor === SandboxedProcessError) {
      throw new ConversionFailedError(`Native FFmpeg transcoding failed for ${src} -> ${resolveEffectiveMediaTarget(tgt, options)}: ${err.message}`);
    }
    if (err instanceof InputPixelLimitError || err instanceof ConversionFailedError || options.throwOnUnavailable) {
      throw err;
    }
    // A missing sandbox is not a missing tool: it is never reported as "nothing converted".
    rethrowSandboxUnavailable(err);
    return null;
  }
}



const EPS_TARGET = 'eps';
const PNG_FORMAT = 'png';
/** Poppler tools: default and ceiling for the run time, and for the bytes read from a tool's output pipes. */
const POPPLER_DEFAULT_TIMEOUT_MS = PAGE_LOOP_STAGE.defaultMs;
const POPPLER_MAX_TIMEOUT_MS = PAGE_LOOP_STAGE.maxMs;
const POPPLER_DEFAULT_MAX_BUFFER_BYTES = 100 * 1024 * 1024;
const POPPLER_MAX_BUFFER_BYTES = 500 * 1024 * 1024;

interface ChainOutputContext {
  /** The engine reported for the result: the one that did the page rendering. */
  engine: WorkerConversionResult['engineUsed'];
  baseName: string;
  options: WorkerEngineOptions;
  input: Buffer | WorkerVfsPayload;
  startTime: number;
}

/** Writes a chain's final bytes where the request asked for them, like every other engine does. */
async function persistChainOutput(buffer: Buffer, extension: string, context: ChainOutputContext): Promise<WorkerConversionResult> {
  return persistChainFile(extension, context, (outputPath) => fs.writeFileSync(outputPath, buffer));
}

/** Like {@link persistChainOutput} for a result that `write` puts into the file itself, so it is never held as one buffer. */
async function persistChainFile(
  extension: string,
  context: ChainOutputContext,
  write: (outputPath: string) => void | Promise<void>
): Promise<WorkerConversionResult> {
  return withSandboxDir('easyconvert-chain-', async (tempDir) => {
    const outputPath = path.join(tempDir, `output.${extension}`);
    await write(outputPath);
    const vfsPayload = Buffer.isBuffer(context.input) ? undefined : context.input;
    const persistedPath = preserveOutput(outputPath, extension, context.options, vfsPayload);
    return createConversionResult(persistedPath, extension, context.baseName, context.engine, Date.now() - context.startTime);
  });
}

/**
 * Re-encodes every page Poppler rendered. A single page is one file; several pages arrive as the ZIP of per-page
 * files every Poppler route returns, and leave as a ZIP with the same entry names and the new extension; `pagesAtOnce`
 * pages are encoded at a time, and the entries stay in the order of the rendered ones.
 */
async function reencodeRenderedPages(
  rendered: WorkerConversionResult,
  renderedExtension: string,
  targetExtension: string,
  encode: (page: Buffer, entryName: string, remainingMs: number) => Promise<Buffer>,
  context: ChainOutputContext,
  pagesAtOnce = 1
): Promise<WorkerConversionResult> {
  const timeout = Math.min(stageTimeoutMs(context.options, POPPLER_DEFAULT_TIMEOUT_MS), POPPLER_MAX_TIMEOUT_MS);
  try {
    if (!rendered.filename.endsWith('.zip')) {
      const pageBuffer = await encode(rendered.buffer, rendered.filename, timeout);
      assertRasterOutputWithinLimit(pageBuffer.length, targetExtension, ARCHIVE_SECURITY_LIMITS.MAX_UNCOMPRESSED_SIZE, false);
      return await persistChainOutput(pageBuffer, targetExtension, context);
    }
    const pages = await ZipArchive.loadAsync(rendered.buffer);
    const entryNames = Object.keys(pages.files)
      .filter((name) => !pages.files[name]?.dir)
      .sort((a, b) => a.localeCompare(b));
    const budget = pageLoopBudget(context.options, entryNames.length, timeout);
    const encoded = new Array<ZipFile>(entryNames.length);
    const renderedSuffix = `.${renderedExtension}`;
    let totalEncodedBytes = 0;
    await runBounded(entryNames.map((entryName, index) => async () => {
      const remaining = budget.remainingMs();
      const stem = entryName.endsWith(renderedSuffix) ? entryName.slice(0, -renderedSuffix.length) : entryName;
      const zipEntry = pages.files[entryName];
      if (!zipEntry) throw new Error(`Rendered page entry "${entryName}" missing from intermediate ZIP.`);
      const page = await zipEntry.async('nodebuffer');
      const pageBuffer = await encode(page, entryName, remaining);
      totalEncodedBytes += pageBuffer.length;
      assertRasterOutputWithinLimit(totalEncodedBytes, targetExtension, ARCHIVE_SECURITY_LIMITS.MAX_UNCOMPRESSED_SIZE, true);
      encoded[index] = { name: `${stem}.${targetExtension}`, data: pageBuffer };
    }), pagesAtOnce);
    return await persistChainFile('zip', context, (outputPath) => writeDeflatedZipFile(outputPath, encoded));
  } finally {
    // The intermediate pages are an implementation detail of this chain: never leave them on disk.
    discardPersistedOutput(rendered.filePath, context.input, context.options);
  }
}

/** The page images written by an encoder from PNG renders: page selection already happened in Poppler. */
function encoderOptions(options: WorkerEngineOptions): ConversionOptions {
  return { ...options, page: undefined, pages: undefined, multiPageOutput: undefined, password: undefined };
}

/** Options for a chain's first step: its output is an intermediate, so it is never written to the requested path. */
function intermediateOptions(options: WorkerEngineOptions): WorkerEngineOptions {
  return { ...options, outputPath: undefined } as WorkerEngineOptions;
}

/** PDF pages to avif, bmp, gif, ico, odd, psd or webp: pdftoppm renders PNG pages, then the image encoder writes the target. */
async function convertPdfToEncodedRaster(
  input: Buffer | WorkerVfsPayload,
  tgt: string,
  options: WorkerEngineOptions,
  originalFilename: string,
  context: ChainOutputContext
): Promise<WorkerConversionResult | null> {
  if (tgt === 'bmp') {
    let pdfBytes: Buffer | undefined;
    try { pdfBytes = loadPdfInputBuffer(input); } catch { pdfBytes = undefined; }
    await assertPdfBmpOutputWithinLimit(
      pdfBytes, options, (count) => pagesOfIntervals(resolveRequestedPages(options, count, true)), ARCHIVE_SECURITY_LIMITS.MAX_UNCOMPRESSED_SIZE
    );
  }
  const rendered = await convertWithNativePoppler(input, 'pdf', PNG_FORMAT, { ...intermediateOptions(options), intermediateRaster: true }, originalFilename);
  if (!rendered) return null;
  return withPageRenderLanes((lanes) =>
    reencodeRenderedPages(
      rendered, PNG_FORMAT, tgt,
      async (page, entryName, remainingMs) => (await convertImage(page, tgt, { ...encoderOptions(options), timeoutMs: remainingMs }, entryName, PNG_FORMAT)).buffer,
      context, lanes
    )
  );
}

/**
 * PDF pages to DXF, EMF or WMF: pdftocairo draws each page as SVG geometry and the writer of the target (`svg-page-encoders.ts`)
 * turns the geometry into the format, reading the PDF's text layer for a page whose bitmap-font characters DXF writes as text.
 */
async function convertPdfToSvgPageFormat(
  input: Buffer | WorkerVfsPayload,
  tgt: string,
  options: WorkerEngineOptions,
  originalFilename: string,
  context: ChainOutputContext
): Promise<WorkerConversionResult | null> {
  const rendered = await convertWithNativePoppler(input, 'pdf', SVG_FORMAT, intermediateOptions(options), originalFilename);
  if (!rendered) return null;
  return withConversionWarnings(() => withSvgPageEncoder(tgt, rendered, () => loadPdfInputBuffer(input), options, (encode) => withPageRenderLanes((lanes) => reencodeRenderedPages(rendered, SVG_FORMAT, tgt, encode, context, lanes)), { officeSuite: officeMetafileRun((page, source, to) => convertWithHeadlessOffice(page, source, to, { ...intermediateOptions(options), throwOnUnavailable: true, password: undefined, page: undefined, pages: undefined }, 'page.pdf'), (filePath) => discardPersistedOutput(filePath, input, options)), pageRaster: pageRasterRun((poppler) => convertWithNativePoppler(input, 'pdf', PNG_FORMAT, { ...intermediateOptions(options), intermediateRaster: true, throwOnUnavailable: true, ...poppler }, originalFilename), (filePath) => discardPersistedOutput(filePath, input, options)) }));
}

/**
 * PDF pages to PostScript with pdftops. PostScript holds many pages: one file covers the selected pages, which
 * must be consecutive. EPS holds one picture, so each page becomes its own EPS file and several pages come back
 * as the ZIP of per-page files every Poppler route returns (`multiPageOutput: 'first'` keeps page one).
 */
async function convertPdfToPostScript(
  input: Buffer | WorkerVfsPayload,
  tgt: string,
  options: WorkerEngineOptions,
  originalFilename: string,
  startTime: number
): Promise<WorkerConversionResult | null> {
  const pdftopsBin = resolveBinaryFor('pdftops');
  if (!pdftopsBin) {
    if (options.throwOnUnavailable) {
      throw new EngineUnavailableError('pdftops', 'pdftops binary is not installed or not in PATH');
    }
    return null;
  }
  const timeout = Math.min(stageTimeoutMs(options, POPPLER_DEFAULT_TIMEOUT_MS), POPPLER_MAX_TIMEOUT_MS);
  const maxBuffer = Math.min(options.maxBufferBytes || POPPLER_DEFAULT_MAX_BUFFER_BYTES, POPPLER_MAX_BUFFER_BYTES);
  const isEps = tgt === EPS_TARGET;
  const run = (tempDir: string, inputPath: string, args: string[], budget: PageLoopBudget, watchSignal?: AbortSignal) =>
    launchSandboxedBinary(pdftopsBin, args, { cwd: tempDir, workDir: tempDir, readDirs: [inputPath], timeoutMs: budget.remainingMs(), maxBuffer, memoryLimitMb: POPPLER_MEMORY_LIMIT_MB, maxFileSize: POPPLER_MAX_FILE_SIZE, networkIsolated: true, signal: watchSignal ?? options.signal, expectedOutputBytes: 0 });

  return executePopplerRender({
    sandboxPrefix: 'easyconvert-poppler-ps-',
    singleFile: !isEps,
    tgt,
    input,
    options,
    originalFilename,
    startTime,
    timeout,
    filterOutputFile: (f) => f.endsWith(`.${tgt}`),
    missingOutputError: `pdftops execution completed without producing any .${tgt} output`,
    renderPages: async (tempDir, inputPath, intervals, _early, watchSignal) => {
      if (isEps) {
        const epsPages = pagesOfIntervals(intervals);
        const budget = pageLoopBudget(options, epsPages.length, timeout);
        await withPageRenderLanes((lanes) => writeEpsPages(epsPages, tempDir, inputPath, (dir, args) => run(dir, inputPath, args, budget, watchSignal), lanes));
        return;
      }
      const onlyInterval = intervals[0];
      if (intervals.length !== 1 || !onlyInterval) {
        throw new InvalidPageRangeError('PostScript output holds one run of consecutive pages: select a single range such as 2-4.');
      }
      const { start: first, end: last } = onlyInterval;
      await run(tempDir, inputPath, ['-f', String(first), '-l', String(last), inputPath, path.join(tempDir, `output.${tgt}`)], pageLoopBudget(options, 1, timeout), watchSignal);
    },
  });
}

/**
 * A rendered PDF as HTML: the document text, page by page, from the in-process PDF reader. It fails with a typed
 * error when the pages hold no text, so a presentation of pictures never becomes an empty page.
 */
async function convertPdfToHtml(
  pdf: Buffer,
  options: WorkerEngineOptions,
  originalFilename: string,
  input: Buffer | WorkerVfsPayload,
  engine: WorkerConversionResult['engineUsed']
): Promise<WorkerConversionResult> {
  const startTime = Date.now();
  const baseName = safeOutputStem(originalFilename);
  const html = await convertFile(pdf, 'pdf', HTML_TARGET, encoderOptions(options), `${baseName}.pdf`);
  const body = HTML_BODY_PATTERN.exec(html.buffer.toString('utf-8'))?.[1] ?? '';
  if (body.replace(HTML_TAG_PATTERN, '').trim() === '') {
    throw new ConversionFailedError('The rendered pages hold no text, so there is nothing to write as HTML.');
  }
  return persistChainOutput(html.buffer, HTML_TARGET, { engine, baseName, options, input, startTime });
}

/**
 * Turns a PDF into any target a native tool chain writes from PDF pages: Poppler images and SVG, the encoded
 * rasters (pdftoppm, then the image encoder), PostScript and EPS (pdftops) and DXF (pdftocairo, then the DXF
 * writer). Returns null for any other target, and for a missing tool unless the caller asked for an error.
 */
export async function convertPdfPagesWithNativeTools(
  input: Buffer | WorkerVfsPayload,
  targetFormat: string,
  options: WorkerEngineOptions = {},
  originalFilename = 'file'
): Promise<WorkerConversionResult | null> {
  const tgt = validateFormat(targetFormat);
  if (!isPdfChainTarget(tgt)) return null;
  const startTime = Date.now();
  const baseName = safeOutputStem(originalFilename);
  const context: ChainOutputContext = { engine: 'native-poppler', baseName, options, input, startTime };
  if (ENCODED_RASTER_TARGETS.has(tgt)) return convertPdfToEncodedRaster(input, tgt, options, originalFilename, context);
  if (isSvgPageTarget(tgt)) return convertPdfToSvgPageFormat(input, tgt, options, originalFilename, context);
  if (POSTSCRIPT_TARGETS.has(tgt)) return convertPdfToPostScript(input, tgt, options, originalFilename, startTime);
  return convertWithNativePoppler(input, 'pdf', tgt, options, originalFilename);
}

/**
 * Decodes camera RAW sensor data natively with LibRaw (`dcraw_emu`) into a 16-bit sRGB TIFF, then
 * encodes the requested target from it with the in-process image pipeline.
 */
export async function convertWithNativeRaw(
  input: Buffer | WorkerVfsPayload,
  sourceFormat: string,
  targetFormat: string,
  options: WorkerEngineOptions = {},
  originalFilename = 'file'
): Promise<WorkerConversionResult | null> {
  const src = validateFormat(sourceFormat);
  const tgt = validateFormat(targetFormat);
  if (!RAW_CAMERA_FORMATS.has(src) || RAW_PACKAGING_TARGETS.has(tgt)) return null;
  const dcrawBin = resolveBinaryFor('dcrawEmu');
  if (!dcrawBin) {
    if (options.throwOnUnavailable) {
      throw new EngineUnavailableError('dcraw_emu', 'dcraw_emu (libraw-bin) is not installed or not in PATH');
    }
    return null;
  }

  const baseName = safeOutputStem(originalFilename);
  const startTime = Date.now();
  const timeout = Math.min(stageTimeoutMs(options, RAW_DECODE_DEFAULT_TIMEOUT_MS), RAW_DECODE_MAX_TIMEOUT_MS);

  return withConversionWarnings(() => withSandboxDir('easyconvert-raw-', async (tempDir) => {
    const { inputPath } = resolveInputContext(input, src, tempDir);
    assertRawSensorPixels(inputPath);
    const decodedPath = path.join(tempDir, 'decoded.tiff');
    let corruptedAt: number | null = null;
    let developed = src === 'nef' ? extractNikonScannerRgbPicture(inputPath, decodedPath, tgt) : null;
    if (developed === null) {
      const snapshotDecoder = () => resolveBinaryFor('dcrawEmuHe');
      const decoder = rawDecoderFor(src, inputPath, dcrawBin, snapshotDecoder);
      let decoderStderr = '';
      const decodeFlags = rawDecodeFlagsFor(tgt, options);
      const decodeEnv = rawDecodeEnvFor(src);
      const decode = (program: string) => launchSandboxedBinary(program, [...decodeFlags, '-Z', decodedPath, inputPath], {
        cwd: tempDir, workDir: tempDir, readDirs: [inputPath], timeoutMs: timeout,
        maxBuffer: options.maxBufferBytes || 100 * 1024 * 1024, maxFileSize: RAW_DECODE_MAX_OUTPUT_BYTES,
        memoryLimitMb: RAW_DECODE_MEMORY_LIMIT_MB, networkIsolated: true, signal: options.signal, expectedOutputBytes: 0,
        env: decodeEnv,
      });
      try {
        const run = await decodeWithSnapshotFallback(decode, decoder, snapshotDecoder);
        decoderStderr = run.stderr.toString('utf-8').trim();
      } catch (err) {
        if (err instanceof SandboxedBufferLimitError || err instanceof SandboxedMemoryLimitError) {
          // The decoder hit its output-size or memory ceiling: the input demands more than the limits allow.
          throw new RawDecodeError(`Native RAW decoder exceeded its output limit or memory limit on the .${src} file`);
        }
        if (err instanceof SandboxedProcessError) {
          recordDecoderOutput(err.stderr);
          throw new RawDecodeError(
            `Native RAW decoder rejected the .${src} file`,
            RAW_DECODE_UNRECOGNIZED_PATTERN.test(err.stderr)
          );
        }
        throw err;
      }
      if (!sandboxOutputSize(decodedPath)) {
        throw new RawDecodeError(`Native RAW decoder produced no image for the .${src} file`);
      }

      // LibRaw reports damaged input on stderr and may still exit 0 with a partly filled image.
      corruptedAt = decoderWarningOffset({ src, stderr: decoderStderr, inputPath });
      const layout = readDecodedTiffLayout(decodedPath);
      assertWithinPixelCap(layout);
      assertCompleteDecodedImage(decodedPath, layout);
      assertDecodedRawWhole({ src, inputPath, decodedPath, layout, warned: corruptedAt !== null });
      developed = developedRawPicture(decodedPath, layout, tgt);
    }

    let converted = await convertImage(developed, tgt, options, originalFilename, 'tiff');
    if (tgt === 'png' && wantsPngOptimiser(options)) {
      converted = await withOptimisedPng(converted, { signal: options.signal });
    }
    if (corruptedAt !== null) reportConversionWarning(dataCorruptedWarning(corruptedAt));
    if (!wantsOutputOnDisk(input, options)) {
      return createBufferConversionResult(converted.buffer, tgt, baseName, 'native-raw', Date.now() - startTime);
    }
    const persistedPath = writeOutputSegments([converted.buffer], tgt, options, Buffer.isBuffer(input) ? undefined : input);
    return createConversionResult(persistedPath, tgt, baseName, 'native-raw', Date.now() - startTime);
  }));
}

/**
 * Writes an SVG (or a Sketch or sK1 drawing, read into one) as a vector PDF with librsvg's `rsvg-convert` (see svg-render.ts). The SVG is sanitised first and the renderer
 * runs in the sandbox without network. Returns null when the target is not PDF or `rsvg-convert` is missing and the caller
 * did not ask for an error.
 */
export async function convertWithNativeSvg(
  input: Buffer | WorkerVfsPayload,
  sourceFormat: string,
  targetFormat: string,
  options: WorkerEngineOptions = {},
  originalFilename = 'file'
): Promise<WorkerConversionResult | null> {
  const src = validateFormat(sourceFormat);
  const tgt = validateFormat(targetFormat);
  if (!isSvgRouteSource(src) || tgt !== PDF_SOURCE_FORMAT) return null;
  const renderer = resolveBinaryFor('rsvgConvert');
  if (!renderer) {
    if (options.throwOnUnavailable) {
      throw new EngineUnavailableError('rsvg-convert', 'rsvg-convert (librsvg2-bin) is not installed or not in PATH');
    }
    return null;
  }
  const svg = normalizeSvgForRendering(sanitizeSvgDocument(await svgTextOfSource(src, readRawInputBuffer(input))));
  return renderSvgAsPdf({ svg, renderer, input, options, originalFilename });
}

/** A program that draws the pages of a source no other engine can: it writes a PDF (the XPS and DjVu routes also count its pages). */
interface FixedPageRoute {
  sources: ReadonlySet<string>;
  /** The engine a request names to choose this route. */
  engine: EngineId;
  /** The engine label and the prefix of the fallback chain entry. */
  label: string;
  /** The key of the program in `BINARY_PATHS`; its path setting in the environment is `<BINARY>_PATH`. */
  binary: NativeBinaryName;
  /** The program as the unavailable error names it. */
  program: string;
  render: (job: PostScriptJob & Pick<XpsJob, 'countPdfPages'>) => Promise<WorkerConversionResult | null>;
}
/**
 * PostScript (EPS, PS) goes through the interpreter (postscript-render.ts), XPS and OpenXPS through GhostXPS (xps-render.ts),
 * DjVu through `ddjvu` (djvu-render.ts). All hand the PDF, for targets other than PDF, to the native tools every PDF source uses (Poppler images and SVG, the
 * encoded rasters, pdftops and the DXF writer).
 */
const FIXED_PAGE_ROUTES: readonly FixedPageRoute[] = [
  { sources: FIXED_PAGE_SOURCES.ghostscript, engine: 'ghostscript', label: 'native-postscript', binary: 'ps2pdf', program: 'ps2pdf (Ghostscript)', render: convertPostScript },
  { sources: FIXED_PAGE_SOURCES.ghostxps, engine: 'ghostxps', label: 'native-xps', binary: 'gxps', program: 'gxps (GhostXPS)', render: convertXps },
  { sources: FIXED_PAGE_SOURCES.djvulibre, engine: 'djvulibre', label: 'native-djvu', binary: 'ddjvu', program: 'ddjvu (djvulibre)', render: convertDjvu },
];
/** What a fixed page route is asked to draw: the source, its bytes and the request. */
type FixedPageRequest = Pick<PostScriptJob, 'input' | 'src' | 'tgt' | 'options' | 'originalFilename'>;
/**
 * Draws a source of `route` and returns null when its program is missing and the caller did not ask for an error; with
 * `throwOnUnavailable` a missing program is an EngineUnavailableError.
 */
async function convertWithFixedPageRoute(route: FixedPageRoute, request: FixedPageRequest): Promise<WorkerConversionResult | null> {
  const interpreter = resolveNativeBinary(route.binary);
  if (!interpreter && request.options.throwOnUnavailable) throw new EngineUnavailableError(route.binary, `${route.program} is not installed or not in PATH`);
  if (!interpreter) return null;
  return route.render({ ...request, interpreter, convertPdfPages: convertPdfPagesWithNativeTools, countPdfPages: countPagesOfReadablePdf });
}

/**
 * Decodes Sigma X3F and Raspberry Pi RAW frames in-process into 16-bit sRGB and encodes the requested
 * target from it. Returns null when the file is not one of those layouts (a `.raw` file without a
 * "BRCM" block belongs to the LibRaw engine), so the caller can route it elsewhere.
 */
export async function convertWithInProcessRawSensor(
  input: Buffer | WorkerVfsPayload,
  sourceFormat: string,
  targetFormat: string,
  options: WorkerEngineOptions = {},
  originalFilename = 'file'
): Promise<WorkerConversionResult | null> {
  const src = validateFormat(sourceFormat);
  const tgt = validateFormat(targetFormat);
  if (!IN_PROCESS_RAW_SENSOR_FORMATS.has(src) || RAW_PACKAGING_TARGETS.has(tgt)) return null;
  const file = readRawInputBuffer(input);
  const recognized = src === 'x3f' ? isX3f(file) : findBrcmTrailer(file) >= 0;
  if (!recognized) return null;

  const startTime = Date.now();
  const timeout = Math.min(stageTimeoutMs(options, RAW_DECODE_DEFAULT_TIMEOUT_MS), RAW_DECODE_MAX_TIMEOUT_MS);
  const decoded = await decodeRawInThread(src as 'x3f' | 'raw', file, timeout, options.signal);
  const intermediate = encode16BitTiff(decoded.width, decoded.height, decoded.rgb16);
  const converted = await convertImage(intermediate, tgt, options, originalFilename, 'tiff');
  const baseName = safeOutputStem(originalFilename);
  if (!wantsOutputOnDisk(input, options)) {
    return createBufferConversionResult(converted.buffer, tgt, baseName, 'in-process-raw', Date.now() - startTime);
  }
  const persistedPath = writeOutputSegments([converted.buffer], tgt, options, Buffer.isBuffer(input) ? undefined : input);
  return createConversionResult(persistedPath, tgt, baseName, 'in-process-raw', Date.now() - startTime);
}

/**
 * Universal Worker Conversion Orchestrator.
 * Dispatches to native container engines first, with fail-closed security and pure TS fallback.
 */
const HTML_BODY_PATTERN = /<body[^>]*>([\s\S]*)<\/body>/i;
const HTML_TAG_PATTERN = /<[^>]*>/g;

/**
 * Renders text or HTML to PDF with LibreOffice: the staged HTML when the route has one (HTML,
 * Markdown, HWP, or text with an orientation), otherwise the text file itself.
 */
async function convertTextPdfWithHeadlessOffice(
  input: Buffer | WorkerVfsPayload,
  src: string,
  options: WorkerEngineOptions,
  originalFilename: string,
  stagedHtml?: Buffer
): Promise<WorkerConversionResult | null> {
  if (!stagedHtml) {
    return convertWithHeadlessOffice(input, src, 'pdf', options, originalFilename);
  }
  if (!resolveBinaryFor('soffice')) {
    throw new EngineUnavailableError('soffice', 'LibreOffice binary is not installed or not in PATH');
  }
  const stagedInput: Buffer | WorkerVfsPayload = Buffer.isBuffer(input) ? stagedHtml : { inputBuffer: stagedHtml, outputPath: input.outputPath };
  return convertWithHeadlessOffice(stagedInput, HTML_FORMAT, 'pdf', options, originalFilename);
}

function utf8WhitespaceSpan(buf: Uint8Array, i: number): number {
  const b0 = buf[i];
  if (b0 === undefined) return 0;
  if (b0 === 0x20 || (b0 >= 0x09 && b0 <= 0x0d)) return 1;
  const rem = buf.length - i;
  if (b0 === 0xc2 && rem >= 2 && buf[i + 1] === 0xa0) return 2;
  if (rem < 3) return 0;
  const b1 = buf[i + 1];
  const b2 = buf[i + 2];
  if (b1 === undefined || b2 === undefined) return 0;
  if (b0 === 0xef && b1 === 0xbb && b2 === 0xbf) return 3;
  if (b0 === 0xe3 && b1 === 0x80 && b2 === 0x80) return 3;
  if (b0 === 0xe1 && b1 === 0x9a && b2 === 0x80) return 3;
  if (b0 !== 0xe2) return 0;
  if (b1 === 0x81 && b2 === 0x9f) return 3;
  if (b1 !== 0x80) return 0;
  return (b2 >= 0x80 && b2 <= 0x8a) || b2 === 0xa8 || b2 === 0xa9 || b2 === 0xaf ? 3 : 0;
}

/** Whether UTF-8 text bytes hold any non-whitespace character in O(1) memory (form feeds and BOM count as blank). */
export function hasNonWhitespaceBytes(buf: Uint8Array): boolean {
  let i = 0;
  while (i < buf.length) {
    const span = utf8WhitespaceSpan(buf, i);
    if (span === 0) return true;
    i += span;
  }
  return false;
}

function hasNonWhitespaceOutput(res: WorkerConversionResult): boolean {
  if (!res.filePath) return hasNonWhitespaceBytes(res.buffer);
  const fd = fs.openSync(res.filePath, 'r');
  const chunk = Buffer.allocUnsafe(4096);
  let carry = 0;
  try {
    for (;;) {
      const read = fs.readSync(fd, chunk, carry, chunk.length - carry, null);
      const total = carry + read;
      if (total === 0) return false;
      const view = chunk.subarray(0, total);
      const limit = read === 0 ? total : Math.max(0, total - 2);
      let i = 0;
      while (i < limit) {
        const span = utf8WhitespaceSpan(view, i);
        if (span === 0) return true;
        i += span;
      }
      if (read === 0) return hasNonWhitespaceBytes(view.subarray(i));
      carry = total - i;
      if (carry > 0) chunk.copyWithin(0, i, total);
    }
  } finally {
    fs.closeSync(fd);
  }
}

function attachFallbackChain(
  result: WorkerConversionResult,
  fallbackChain: string[] | undefined,
  metadata?: WorkerConversionResult['metadata']
): WorkerConversionResult {
  const descriptors = Object.getOwnPropertyDescriptors(result);
  descriptors.fallbackChain = { value: fallbackChain, writable: true, enumerable: true, configurable: true };
  if (metadata !== undefined) {
    descriptors.metadata = { value: metadata, writable: true, enumerable: true, configurable: true };
  }
  return Object.create(Object.getPrototypeOf(result), descriptors) as WorkerConversionResult;
}



/**
 * Converts one file. The images an HTML page names are fetched through one session for the whole call, so the caps on
 * their number, size and time hold across the LibreOffice route and the in-process route that may follow it.
 */
export function executeWorkerConversion(
  input: Buffer | WorkerVfsPayload,
  sourceFormat: string,
  targetFormat: string,
  options: WorkerEngineOptions = {},
  originalFilename = 'file'
): Promise<WorkerConversionResult> {
  // Options that are not an object are refused by the conversion itself; here only their signal is read.
  return runWithImageFetchSession(options?.signal, () => convertWithOfficeSuiteRoutes(input, sourceFormat, targetFormat, options, originalFilename));
}

/** What the office-suite routes run on: the LibreOffice run, the whole conversion of the interchange file, and the clean-up of intermediate output. */
const OFFICE_SUITE_DEPS: OfficeSuiteRouteDeps = {
  writeWithOfficeSuite: convertWithHeadlessOffice,
  convert: convertWithOfficeSuiteRoutes,
  discardOutput: discardPersistedOutput,
};

/**
 * One conversion of the request's image session. A target only calibre writes, or a book only calibre reads, goes to `ebook-convert`; a text pair pandoc writes goes to `pandoc`; a format only the office
 * suite reads goes to a target it does not write through an interchange file, a table written as `.xls` through an XLSX workbook;
 * any other conversion runs the engines, and a legacy Office document that the strict in-process reader refuses is then tried by
 * the office suite.
 */
async function convertWithOfficeSuiteRoutes(
  input: Buffer | WorkerVfsPayload,
  sourceFormat: string,
  targetFormat: string,
  options: WorkerEngineOptions = {},
  originalFilename = 'file'
): Promise<WorkerConversionResult> {
  assertConversionOptionsObject(options, targetFormat);
  options.signal?.throwIfAborted();
  const request = { input, src: validateFormat(sourceFormat), tgt: validateFormat(targetFormat), options, originalFilename };
  if (isSubtitlePair(request.src, request.tgt)) return convertSubtitle(request, resolveBinaryFor('ffmpeg'), assertNotSpoofedFileVfs);
  if (isCalibreOnlyPair(request.src, request.tgt)) {
    assertNotSpoofedFileVfs(input, request.src, originalFilename);
    return convertWithCalibre(OFFICE_SUITE_DEPS, request, resolveBinaryFor('ebookConvert'));
  }
  if (isPandocPair(request.src, request.tgt)) return convertWithPandoc(request, resolveBinaryFor('pandoc'), assertNotSpoofedFileVfs);
  const interchange = interchangeFor(request, isPdfChainTarget(request.tgt) || ARCHIVE_TARGET_FORMATS.has(request.tgt));
  // An interchange file and an .xls are written by the office suite or the table writers, which have not checked the declared source.
  if (interchange !== undefined || request.tgt === BIFF8_TARGET) assertNotSpoofedFileVfs(input, request.src, originalFilename);
  return (interchange !== undefined
    ? convertThroughInterchange(OFFICE_SUITE_DEPS, request, interchange)
    : convertBridgedTarget(OFFICE_SUITE_DEPS, request, () => convertMarkupPageImages(OFFICE_SUITE_DEPS, request, () => convertXlsTarget(OFFICE_SUITE_DEPS, request, () => convertWithinImageSession(input, sourceFormat, targetFormat, options, originalFilename))))).catch(async (refusal: unknown) => {
    const retried = (interchange === undefined && options.engine !== BUILT_IN_ENGINE ? await retryRefusedLegacyDocument(OFFICE_SUITE_DEPS, request, refusal) : undefined) ?? await retryRefusedEbookWithCalibre(OFFICE_SUITE_DEPS, request, refusal, resolveBinaryFor('ebookConvert'));
    if (retried) return retried;
    throw refusal;
  });
}

/**
 * The PDF the in-process renderer draws for an HTML page, when the office suite's PDF has words past the edge of their page
 * (docs/policy-decisions.md entry 90), and `null` when the office suite's PDF stays: no word is past an edge, the PDF could not be
 * checked, the request needs the office suite (a PDF standard) or forbids the in-process engine, or the in-process renderer
 * refuses the page. The office suite's output is discarded only once the other PDF exists.
 */
/** Whether the in-process converter may run for this request: not when it forbids the fallback, nor when it chose a program as its engine. */
function inProcessAllowed(options: WorkerEngineOptions): boolean {
  return options.inProcessFallback !== false && engineAllowsRoute(options.engine, BUILT_IN_ENGINE);
}

async function inProcessPdfInsteadOfOverflow(
  officeRes: WorkerConversionResult,
  request: { input: Buffer | WorkerVfsPayload; src: string; options: WorkerEngineOptions; originalFilename: string },
  startTime: number
): Promise<WorkerConversionResult | null> {
  const { input, src, options, originalFilename } = request;
  if (options.pdfStandard || !inProcessAllowed(options)) return null;
  const overflow = await wordsPastEdgeOfOfficePdf(officeRes);
  if (overflow === null) return null;
  options.signal?.throwIfAborted();
  let rendered: ConversionResult;
  try {
    rendered = await convertFile(readRawInputBuffer(input), src, 'pdf', options, originalFilename);
  } catch {
    // An aborted job ends here; any other refusal leaves the office suite's PDF as it was.
    options.signal?.throwIfAborted();
    return null;
  }
  discardPersistedOutput(officeRes.filePath, input, options);
  const vfsPayload = Buffer.isBuffer(input) ? undefined : input;
  return internalFallbackResult(rendered, inProcessOutputPath('pdf', options, vfsPayload), startTime, {
    reason: overflow,
    chain: [`native-soffice: ${overflow}`],
  });
}

interface ConversionStageContext {
  input: Buffer | WorkerVfsPayload;
  src: string;
  tgt: string;
  options: WorkerEngineOptions;
  nativeOptions: WorkerEngineOptions;
  originalFilename: string;
  startTime: number;
  isNativeTextPdf: boolean;
  textPdfRoute: Awaited<ReturnType<typeof planTextPdfRoute>>;
  plan: ReturnType<typeof planNativeRoutes>;
  fallbackReason?: string;
  lastUnavailable?: EngineUnavailableError;
  fallbackChain: string[];
}

function recordUnavailable(ctx: ConversionStageContext, label: string, err: EngineUnavailableError): void {
  ctx.fallbackChain.push(`${label}: ${err.message}`);
  ctx.fallbackReason = err.message;
  ctx.lastUnavailable = err;
}

function withSessionFallback(
  ctx: ConversionStageContext,
  result: WorkerConversionResult,
  metadata?: WorkerConversionResult['metadata']
): WorkerConversionResult {
  return attachFallbackChain(result, ctx.fallbackChain.length > 0 ? ctx.fallbackChain : undefined, metadata);
}

async function tryChromeStage(ctx: ConversionStageContext): Promise<WorkerConversionResult | null> {
  if (!ctx.plan.chrome) return null;
  const { input, options, originalFilename, startTime } = ctx;
  const baseName = safeOutputStem(originalFilename);
  const rendered = await renderHtmlToPdfWithChromium({
    html: readRawInputBuffer(input),
    title: baseName,
    options,
    signal: options.signal,
    timeoutMs: options.timeoutMs,
  });
  const metadata = rendered.warnings.length > 0 ? { warnings: rendered.warnings } : undefined;
  const vfsPayload = Buffer.isBuffer(input) ? undefined : input;
  const result = wantsOutputOnDisk(input, options)
    ? createConversionResult(
        writeOutputSegments([rendered.buffer], 'pdf', options, vfsPayload),
        'pdf',
        baseName,
        'native-chrome',
        Date.now() - startTime
      )
    : createBufferConversionResult(rendered.buffer, 'pdf', baseName, 'native-chrome', Date.now() - startTime);
  return withSessionFallback(ctx, result, metadata);
}

async function tryLibreOfficeStage(ctx: ConversionStageContext): Promise<WorkerConversionResult | null> {
  if (!ctx.plan.libreoffice) return null;
  const { input, src, tgt, options, nativeOptions, originalFilename, startTime, isNativeTextPdf, textPdfRoute } = ctx;
  try {
    const officeRes = isNativeTextPdf
      ? await convertTextPdfWithHeadlessOffice(input, src, nativeOptions, originalFilename, textPdfRoute?.stagedHtml)
      : await convertWithHeadlessOffice(input, src, tgt, nativeOptions, originalFilename);
    if (!officeRes) return null;
    const inProcessPdf =
      isNativeTextPdf && HTML_SOURCES.has(src)
        ? await inProcessPdfInsteadOfOverflow(officeRes, { input, src, options, originalFilename }, startTime)
        : null;
    if (inProcessPdf) return inProcessPdf;
    const stagedWarnings = isNativeTextPdf ? (textPdfRoute?.stagedWarnings ?? []) : [];
    return withSessionFallback(
      ctx,
      officeRes,
      stagedWarnings.length > 0 ? { ...officeRes.metadata, warnings: stagedWarnings } : undefined
    );
  } catch (err) {
    rethrowSandboxUnavailable(err);
    // A request that chose LibreOffice has no in-process render to fall back to: its own failure stands.
    if (isNativeTextPdf && !inProcessAllowed(options) && !(err instanceof EngineUnavailableError)) throw err;
    if (isNativeTextPdf && !options.signal?.aborted) {
      const message = err instanceof Error ? err.message : String(err);
      if (options.pdfStandard) {
        throw new EngineUnavailableError('soffice', `Native LibreOffice engine is required for pdfStandard '${options.pdfStandard}': ${message}`);
      }
      ctx.fallbackChain.push(`native-soffice: ${message}`);
      ctx.fallbackReason = message;
      if (err instanceof EngineUnavailableError) ctx.lastUnavailable = err;
      return null;
    }
    if (err instanceof EngineUnavailableError) {
      if (ctx.plan.recalculate) {
        throw new EngineUnavailableError('soffice', `Spreadsheet formula recalculation requires native LibreOffice engine: ${err.message}`);
      }
      if (options.pdfStandard) {
        throw new EngineUnavailableError('soffice', `Native LibreOffice engine is required for pdfStandard '${options.pdfStandard}': ${err.reason}`);
      }
      recordUnavailable(ctx, 'native-soffice', err);
      return null;
    }
    throw asUnreadableDocument(err, src);
  }
}

async function tryLibreOfficePagesStage(ctx: ConversionStageContext): Promise<WorkerConversionResult | null> {
  if (!ctx.plan.libreofficePages) return null;
  const { input, src, tgt, options, nativeOptions, originalFilename } = ctx;
  let intermediatePdf: WorkerConversionResult | null = null;
  try {
    intermediatePdf = await convertWithHeadlessOffice(input, src, 'pdf', withOfficePageChainLimits(src, nativeOptions), originalFilename);
    if (!intermediatePdf) return null;
    const popplerInput = intermediatePdf.filePath ? { inputPath: intermediatePdf.filePath } : intermediatePdf.buffer;
    const popplerRes = ctx.plan.presentationHtml
      ? await convertPdfToHtml(intermediatePdf.buffer, nativeOptions, originalFilename, input, intermediatePdf.engineUsed)
      : await convertPdfPagesWithNativeTools(popplerInput, tgt, withOfficePageChainLimits(src, nativeOptions), originalFilename);
    return popplerRes ? withSessionFallback(ctx, popplerRes) : null;
  } catch (err) {
    rethrowSandboxUnavailable(err);
    if (isPasswordHandlingUnavailable(err, options.password)) throw err;
    if (err instanceof EngineUnavailableError) {
      recordUnavailable(ctx, 'office-poppler-chain', err);
      return null;
    }
    throw asUnreadableDocument(err, src);
  } finally {
    // The intermediate PDF is an implementation detail of this chain: never leave it on disk.
    discardPersistedOutput(intermediatePdf?.filePath, input, options);
  }
}

async function tryRawSensorAndVectorStages(ctx: ConversionStageContext): Promise<WorkerConversionResult | null> {
  const { input, src, tgt, options, nativeOptions, originalFilename, plan } = ctx;
  if (plan.rawSensor) {
    try {
      const sensorRes = await convertWithInProcessRawSensor(input, src, tgt, nativeOptions, originalFilename);
      if (sensorRes) return withSessionFallback(ctx, sensorRes);
    } catch (err) {
      if (err instanceof RawDecodeError && err.unrecognized && options.allowEmbeddedPreview) {
        ctx.fallbackChain.push(`native-raw: ${err.message}`);
        ctx.fallbackReason = err.message;
      } else {
        throw err;
      }
    }
  }

  if (plan.svg) {
    try {
      const svgRes = await convertWithNativeSvg(input, src, tgt, nativeOptions, originalFilename);
      if (svgRes) return withSessionFallback(ctx, svgRes);
    } catch (err) {
      rethrowSandboxUnavailable(err);
      if (err instanceof EngineUnavailableError) {
        ctx.fallbackChain.push(`native-svg: ${err.message}`);
        ctx.fallbackReason = err.message;
      } else {
        throw err;
      }
    }
  }

  const fixedPageRoute = FIXED_PAGE_ROUTES.find((route) => route.engine === plan.fixedPage);
  if (fixedPageRoute) {
    try {
      const pageRes = await convertWithFixedPageRoute(fixedPageRoute, { input, src, tgt, options: nativeOptions, originalFilename });
      if (pageRes) return withSessionFallback(ctx, pageRes);
    } catch (err) {
      rethrowSandboxUnavailable(err);
      if (err instanceof EngineUnavailableError) {
        recordUnavailable(ctx, fixedPageRoute.label, err);
      } else {
        throw err;
      }
    }
  }

  if (plan.raw) {
    try {
      const rawRes = await convertWithNativeRaw(input, src, tgt, nativeOptions, originalFilename);
      if (rawRes) return withSessionFallback(ctx, rawRes);
    } catch (err) {
      rethrowSandboxUnavailable(err);
      if (err instanceof EngineUnavailableError) {
        recordUnavailable(ctx, 'native-raw', err);
      } else if (err instanceof RawDecodeError && err.unrecognized && options.allowEmbeddedPreview) {
        ctx.fallbackChain.push(`native-raw: ${err.message}`);
        ctx.fallbackReason = err.message;
      } else {
        throw err;
      }
    }
  }

  return null;
}

async function tryFfmpegStage(ctx: ConversionStageContext): Promise<WorkerConversionResult | null> {
  if (!ctx.plan.ffmpeg) return null;
  try {
    const ffmpegRes = await convertWithNativeFfmpeg(ctx.input, ctx.src, ctx.tgt, ctx.nativeOptions, ctx.originalFilename);
    return ffmpegRes ? withSessionFallback(ctx, ffmpegRes) : null;
  } catch (err) {
    rethrowSandboxUnavailable(err);
    if (err instanceof EngineUnavailableError) {
      recordUnavailable(ctx, 'native-ffmpeg', err);
      return null;
    }
    throw err;
  }
}

async function tryPopplerStage(ctx: ConversionStageContext): Promise<WorkerConversionResult | null> {
  if (!ctx.plan.poppler) return null;
  const { input, src, tgt, options, nativeOptions, originalFilename, plan } = ctx;
  try {
    const popplerRes = plan.pdfTextTarget
      ? await convertWithNativePoppler(input, src, tgt, nativeOptions, originalFilename)
      : await convertPdfPagesWithNativeTools(input, tgt, nativeOptions, originalFilename);
    if (popplerRes && plan.pdfTextTarget && inProcessAllowed(options) && !hasNonWhitespaceOutput(popplerRes)) {
      discardPersistedOutput(popplerRes.filePath, input, options);
      if (options.password) {
        throw new UnsupportedOptionError(
          'OCR of a password-protected PDF is not supported: the PDF has no text layer and the in-process OCR engine cannot decrypt it.'
        );
      }
      ctx.fallbackChain.push('native-poppler: pdftotext found no text layer');
      return null;
    }
    return popplerRes ? withSessionFallback(ctx, popplerRes) : null;
  } catch (err) {
    rethrowSandboxUnavailable(err);
    if (isPasswordHandlingUnavailable(err, options.password)) throw err;
    if (err instanceof EngineUnavailableError) {
      recordUnavailable(ctx, 'native-poppler', err);
      return null;
    }
    throw err;
  }
}

async function trySevenZipStage(ctx: ConversionStageContext): Promise<WorkerConversionResult | null> {
  if (!ctx.plan.sevenZip) return null;
  try {
    const p7zRes = await convertWithNative7z(ctx.input, ctx.src, ctx.tgt, ctx.nativeOptions, ctx.originalFilename);
    return p7zRes ? withSessionFallback(ctx, p7zRes) : null;
  } catch (err) {
    rethrowSandboxUnavailable(err);
    if (err instanceof EngineUnavailableError) {
      recordUnavailable(ctx, 'native-7z', err);
      return null;
    }
    throw err;
  }
}

async function convertWithinImageSession(
  input: Buffer | WorkerVfsPayload,
  sourceFormat: string,
  targetFormat: string,
  options: WorkerEngineOptions = {},
  originalFilename = 'file'
): Promise<WorkerConversionResult> {
  assertConversionOptionsObject(options, targetFormat);
  // An aborted job (deadline, cancel) starts no further stage: work that cannot be interrupted must not begin.
  options.signal?.throwIfAborted();
  const declaredSource = validateFormat(sourceFormat);
  const tgt = validateFormat(targetFormat);
  const startTime = Date.now();

  // Fail-closed verification against spoofed file extensions before any native engine execution
  assertNotSpoofedFileVfs(input, declaredSource, originalFilename);
  // An Illustrator file takes the path of the format it is written in (PDF or PostScript); packaging keeps the file as it is.
  const src = declaredSource === ILLUSTRATOR_FORMAT && !RAW_PACKAGING_TARGETS.has(tgt) ? illustratorRouteFormat(input) : declaredSource;

  const nativeOptions: WorkerEngineOptions = { ...options, throwOnUnavailable: true };
  // Opt-in Chromium HTML->PDF runs strictly offline: skip planTextPdfRoute so Node never fetches external images either.
  const textPdfRoute =
    options.engine === 'chrome'
      ? null
      : await planTextPdfRoute(input, src, tgt, originalFilename, options.orientation, {
          requireResources: options.requireResources,
          signal: options.signal,
          forceNative: options.engine === 'libreoffice',
        });
  const isNativeTextPdf = Boolean(textPdfRoute?.preferNative);
  const plan = planNativeRoutes({ src, tgt, input, options: nativeOptions, isNativeTextPdf });

  const ctx: ConversionStageContext = {
    input,
    src,
    tgt,
    options,
    nativeOptions,
    originalFilename,
    startTime,
    isNativeTextPdf,
    textPdfRoute,
    plan,
    fallbackChain: [],
  };

  await assertDrawingPackage(input, src);
  const nativeStages = [
    tryChromeStage,
    tryLibreOfficeStage,
    tryLibreOfficePagesStage,
    tryRawSensorAndVectorStages,
    tryFfmpegStage,
    tryPopplerStage,
    trySevenZipStage,
  ];
  for (const stage of nativeStages) {
    const result = await stage(ctx);
    if (result) return result;
  }

  // 5. In-Repo Pure TS Fallback
  assertInProcessFallbackAllowed(src, tgt, options, ctx.lastUnavailable);
  const inputBuffer = readRawInputBuffer(input);
  let internalRes: ConversionResult;
  try {
    options.signal?.throwIfAborted();
    internalRes = await convertFile(inputBuffer, src, tgt, options, originalFilename);
  } catch (err) {
    if (ctx.lastUnavailable && RAW_CAMERA_FORMATS.has(src) && isRawFallbackDecodeError(err)) {
      throw new EngineUnavailableError(ctx.lastUnavailable.engineName, `${ctx.lastUnavailable.reason} (${err.message})`);
    }
    throw err;
  }
  const vfsPayload = Buffer.isBuffer(input) ? undefined : input;
  return internalFallbackResult(internalRes, inProcessOutputPath(tgt, options, vfsPayload), startTime, {
    reason: ctx.fallbackReason,
    chain: ctx.fallbackChain,
  });
}

function isRawFallbackDecodeError(err: unknown): err is Error {
  return err instanceof UnsupportedRawCompressionError || err instanceof InvalidRawSensorError || err instanceof RawEngineRequiredError;
}

function assertInProcessFallbackAllowed(src: string, tgt: string, options: ConversionOptions, lastUnavailable?: EngineUnavailableError): void {
  const ffmpegMediaRoute = options.engine === 'ffmpeg' && isMediaRoutePair(FORMAT_REGISTRY[src]?.category, tgt);
  if (!inProcessAllowed(options) && !ffmpegMediaRoute) {
    if (lastUnavailable) throw lastUnavailable;
    throw new UnsupportedTargetError(`No ${options.engine === undefined ? 'native engine' : `engine '${options.engine}'`} route converts ${src} to ${tgt}`);
  }
  if (isPdfSourceFormat(src) && options.password && isUnservedPasswordRequest(lastUnavailable)) throw lastUnavailable;
  if (options.pdfStandard && (tgt !== 'pdf' || resolvePdfAConformance(options) === null)) {
    throw new UnsupportedOptionError(`Fallback to pure TypeScript engine is forbidden when pdfStandard ('${options.pdfStandard}') is specified`);
  }
}
