import type { Metadata } from 'sharp';
import { assertEncodedImageWithinLimit, assertInputPixels } from './image-input-limits';
import { OcrEngineUnavailableError } from '../types';
import type { OcrEngineFallback } from './ocr-pdf-combiner';
import {
  OCR_ALTERNATIVE_MIN_EVIDENCE_GAIN,
  OCR_ALTERNATIVE_TRIGGER_QUALITY,
  OCR_ONNX_RESCUE_QUALITY,
  OCR_SMALL_CROP_MAX_HEIGHT_PX,
} from './ocr-config';
import { rethrowSandboxUnavailable } from '../security/process-sandbox';
import { locateLanguageData, locateLanguagesData } from './ocr-language-data';
import { OCR_AUTO_LANGUAGE, resolveOcrLanguages } from './ocr-languages';
import type { OcrQuarterTurn } from './ocr-geometry';
import {
  decideOrientation,
  OSD_LANGUAGE,
  OSD_MIN_QUALITY_GAIN,
  readOrientation,
  type OcrOrientation,
} from './ocr-osd';
import { OCR_DEFAULT_DPI, resolveImageDpi } from './ocr-dpi';
import {
  includesKoreanLanguage,
  KOREAN_ALTERNATIVE_TRIGGER_QUALITY,
  postCorrectKoreanOcrResult,
  scoreKoreanNeuralCandidate,
  shouldEvaluateKoreanNeuralAlternative,
} from './ocr-neural';
import {
  OnnxOcrFailedError,
  OnnxOcrUnavailableError,
  recognizePageWithOnnxHelper,
} from './ocr-onnx-helper';
import type { OnnxRecognizer } from './ocr-onnx';
import {
  chainEngineFallbacks,
  ONNX_PRODUCT_DETECTOR_MAX_SIDE,
  onnxRecognizerRecoverSpaces,
  sayOnnxFallbackOnce,
} from './ocr-onnx-route';
import {
  isRawGrayPage,
  OCR_PREPROCESS_STEPS,
  OCR_UNEVEN_BACKGROUND_RATIO,
  type OcrImageInput,
  type OcrPreprocessCache,
  type OcrPreprocessResult,
  type OcrPreprocessSteps,
} from './ocr-preprocess';
import {
  allowsSingleLineOnlyRescue,
  imageHasInk,
  inferDominantQuarterTurn,
  isBetterAlternativeCandidate,
  isConfirmedEmptyOnnxReading,
  isLowQualityVerticalKoreanOnnx,
  isPredominantlySideways,
  isWideSingleLineHeader,
  KOREAN_VERTICAL_FALLBACK_MAX_QUALITY,
  looksMisread,
  readingEvidence,
  readingQuality,
  resolveAttemptOnnxPlan,
  resolveScriptSwitch,
  selectBetterOnnxReading,
  tesseractPageQuality,
  type LanguageData,
  type OcrRecognitionOptions,
  type RecognitionAttempt,
  type RecognizedPage,
} from './ocr-scoring';
import { findTesseractCli, readPreparedPage } from './ocr-tesseract-exec';

/**
 * Reads the page's orientation and script. A failure is recorded as `unavailable` and the page is
 * recognized as it is, unless detection was demanded, when the failure is raised.
 */
async function detectPageOrientation(
  imageBuffer: OcrImageInput,
  demanded: boolean,
  signal?: AbortSignal
): Promise<{ orientation: OcrOrientation; quarterTurn: OcrQuarterTurn }> {
  const unavailable = { orientation: { status: 'unavailable', rotationApplied: 0 } as OcrOrientation, quarterTurn: 0 as OcrQuarterTurn };
  const data = locateLanguageData(OSD_LANGUAGE);
  if (!data) {
    if (demanded) {
      throw new OcrEngineUnavailableError(
        `Orientation detection needs the '${OSD_LANGUAGE}' OCR data (${OSD_LANGUAGE}.traineddata), which is not available locally.`
      );
    }
    return unavailable;
  }
  try {
    const reading = await readOrientation(imageBuffer, { tessdataDir: data.dir, gzip: data.gzip, cliPath: findTesseractCli() }, signal);
    return decideOrientation(reading);
  } catch (err) {
    rethrowSandboxUnavailable(err);
    if (demanded) throw err;
    return unavailable;
  }
}

async function tryKoreanVerticalFallback(params: {
  first: RecognizedPage;
  requestedLanguage: string;
  osdQuarterTurn: OcrQuarterTurn;
  currentBest: RecognizedPage;
  signal: AbortSignal | undefined;
  attempt: (quarterTurn: OcrQuarterTurn, tesseractLang: string, languageData: () => LanguageData) => Promise<RecognizedPage>;
}): Promise<RecognizedPage | null> {
  const { first, requestedLanguage, osdQuarterTurn, currentBest, signal, attempt } = params;
  if (osdQuarterTurn !== 0 || !isLowQualityVerticalKoreanOnnx(first, requestedLanguage)) return null;
  if (readingQuality(currentBest.result) >= KOREAN_VERTICAL_FALLBACK_MAX_QUALITY) return null;
  const korVertData = locateLanguageData('kor_vert');
  if (!korVertData) return null;
  signal?.throwIfAborted();
  try {
    const vertical = await attempt(0, 'kor_vert', () => korVertData);
    return readingQuality(vertical.result) > readingQuality(currentBest.result) ? vertical : null;
  } catch (err) {
    rethrowSandboxUnavailable(err);
    if (signal?.aborted) throw err;
    return null;
  }
}


/**
 * Recognizes one page and returns the engine's raw scores. `performOcr` calibrates them, and the
 * calibration tables are fitted on this output, so it is exported.
 */
export async function recognizePage(
  imageBuffer: OcrImageInput,
  language: string = 'auto',
  options: OcrRecognitionOptions = {}
): Promise<RecognizedPage> {
  const { steps = OCR_PREPROCESS_STEPS, enginePath, detectOrientation, parallelBands, signal, rescue, precheckedHeader, preferOnnx, skipOnnxRescue } = options;
  signal?.throwIfAborted();
  const requested = resolveOcrLanguages(language);
  const requestedLanguage = requested.joined;
  // The Tesseract data is looked for when Tesseract reads the page: a page the ONNX engine reads needs none of it.
  let located: LanguageData | undefined;
  const requestedData = (): LanguageData => (located ??= locateLanguagesData(language || OCR_AUTO_LANGUAGE, requested.traineddata));

  let checkedHeader: Metadata;
  let imageDpi: { dpi: number; assumed: boolean };
  if (isRawGrayPage(imageBuffer)) {
    assertInputPixels(imageBuffer.width, imageBuffer.height);
    checkedHeader = {
      width: imageBuffer.width,
      height: imageBuffer.height,
      channels: 1,
      space: 'b-w',
      hasAlpha: false,
      orientation: 1,
      ...(imageBuffer.dpi !== undefined ? { density: imageBuffer.dpi } : {}),
    } as Metadata;
    imageDpi =
      imageBuffer.dpi !== undefined
        ? { dpi: imageBuffer.dpi, assumed: false }
        : { dpi: OCR_DEFAULT_DPI, assumed: true };
  } else {
    checkedHeader = precheckedHeader ?? (await assertEncodedImageWithinLimit(imageBuffer));
    // What the page declares about its size, for the searchable PDF; undeclared is recorded as assumed.
    imageDpi = resolveImageDpi(imageBuffer);
  }
  if (detectOrientation === true) assertOrientationDetectable();
  let onnxFallback: OcrEngineFallback | undefined;
  let onnxDeclined = false;
  const failedRecognizers = new Set<OnnxRecognizer>();
  const fallbackOf = (tesseract: OcrEngineFallback | undefined): { engineFallback?: OcrEngineFallback } => {
    const chained = chainEngineFallbacks(onnxFallback, tesseract);
    return chained ? { engineFallback: chained } : {};
  };
  const finish = (page: RecognizedPage, orientation: OcrOrientation): RecognizedPage => {
    // The ONNX reading is kept as the recognizer wrote it: the post-correction is for the Tesseract Korean output.
    const corrected = includesKoreanLanguage(page.result.language) && page.enginePath !== 'onnx'
      ? postCorrectKoreanOcrResult(page.result)
      : page.result;
    return {
      ...page,
      result: { ...corrected, orientation, imageDpi, ...fallbackOf(page.result.engineFallback) },
      ...(onnxDeclined ? { onnxDeclined: true } : {}),
    };
  };

  const attempt = async (quarterTurn: OcrQuarterTurn, tesseractLang: string, languageData: () => LanguageData): Promise<RecognizedPage> => {
    const plan = resolveAttemptOnnxPlan(tesseractLang, enginePath, preferOnnx, failedRecognizers, {
      isWideSingleLine: isWideSingleLineHeader(checkedHeader, quarterTurn),
      skipOnnxRescue,
    });
    if (plan.primary !== null) {
      try {
        const read = await recognizeOnnxAttempt(imageBuffer, tesseractLang, plan.primary, quarterTurn, signal, checkedHeader);
        // A label or a cropped line in which the engine found no text (a bitmap font, a few pixels of text) is read by Tesseract, which has
        // a mode for it; a blank page of any other size is left empty.
        const emptyCrop = (read.result.lineBlocks ?? []).length === 0 && (read.result.imageHeight ?? Infinity) <= OCR_SMALL_CROP_MAX_HEIGHT_PX;
        if (!emptyCrop || enginePath === 'onnx') return read;
      } catch (err) {
        rethrowSandboxUnavailable(err);
        if (enginePath === 'onnx' || signal?.aborted || !(err instanceof OnnxOcrUnavailableError || err instanceof OnnxOcrFailedError)) throw err;
        // The page is still read by Tesseract; a document switch records no fallback and skips a redundant second reading on the same page.
        failedRecognizers.add(plan.primary);
        if (plan.switchedEnglish) {
          onnxDeclined = true;
        } else {
          onnxFallback = { from: 'onnx', to: 'wasm', reason: `onnx-${err.reason}` };
        }
        sayOnnxFallbackOnce(err);
      }
    }
    const secondRecognizer = plan.second;
    const onnxSecondReading =
      secondRecognizer !== null && !onnxDeclined
        ? async (knownHasInk?: boolean): Promise<RecognizedPage | null> => {
            // A page without ink (a blank page) holds no text for the detector either: starting the engine would only cost its load.
            // Reuse `knownHasInk` when preprocessing already inspected the decoded pixels, avoiding a redundant full-page PNG decode.
            const read = async (): Promise<RecognizedPage | null> => {
              const marked = knownHasInk !== undefined ? knownHasInk : await imageHasInk(imageBuffer);
              return marked
                ? recognizeOnnxAttempt(imageBuffer, tesseractLang, secondRecognizer, quarterTurn, signal, checkedHeader)
                : null;
            };
            return rescue ? rescue.run(read) : read();
          }
        : undefined;
    return recognizeAttempt({
      imageBuffer,
      steps,
      quarterTurn,
      tesseractLang,
      languageData: languageData(),
      enginePath: enginePath === 'onnx' ? undefined : enginePath,
      language,
      parallelBands,
      onnxSecondReading,
      onnxSecondSingleLineOnly: plan.secondSingleLineOnly,
      signal,
      precheckedHeader: checkedHeader,
    });
  };

  // Explicit orientation detection runs upfront so 90/270-degree scans are rotated before recognition even if Tesseract reads sideways text.
  if (detectOrientation === true) {
    return recognizeWithExplicitOrientation({
      imageBuffer,
      requested,
      requestedLanguage,
      requestedData,
      signal,
      attempt,
      finish,
    });
  }

  const first = await attempt(0, requestedLanguage, requestedData);
  if (detectOrientation === false) return finish(first, { status: 'disabled', rotationApplied: 0 });
  // When the rotation-invariant ONNX detector confirmed zero text boxes on a full-size page, skip lazy OSD to avoid wasted passes on non-text images.
  if (first.noTextDetected === true || (first.enginePath === 'onnx' && isConfirmedEmptyOnnxReading(first))) {
    return finish(first, { status: 'too-little-text', rotationApplied: 0 });
  }
  const sideways = isPredominantlySideways(first.result, requestedLanguage);
  if (!sideways && !looksMisread(first.result)) return finish(first, { status: 'not-needed', rotationApplied: 0 });

  // The page reads badly or mostly sideways, so it may be sideways, upside down or in another script: look at it. The
  // engine's turn is kept only when reading again scores better (or restores upright page order on a sideways scan), so a
  // doubtful reading costs time and never a page that was read correctly.
  return tryOrientationRetry({
    imageBuffer,
    requested,
    requestedLanguage,
    requestedData,
    detectOrientation,
    sideways,
    signal,
    first,
    attempt,
    finish,
  });
}

async function recognizeWithExplicitOrientation(params: {
  imageBuffer: OcrImageInput;
  requested: { auto: boolean };
  requestedLanguage: string;
  requestedData: () => LanguageData;
  signal: AbortSignal | undefined;
  attempt: (quarterTurn: OcrQuarterTurn, tesseractLang: string, languageData: () => LanguageData) => Promise<RecognizedPage>;
  finish: (page: RecognizedPage, orientation: OcrOrientation) => RecognizedPage;
}): Promise<RecognizedPage> {
  const { imageBuffer, requested, requestedLanguage, requestedData, signal, attempt, finish } = params;
  signal?.throwIfAborted();
  const detection = await detectPageOrientation(imageBuffer, true, signal);
  signal?.throwIfAborted();
  const { switchTo, scriptData } = resolveScriptSwitch(requested, requestedLanguage, detection.orientation);
  const targetLang = switchTo ?? requestedLanguage;
  const targetData = switchTo === null ? requestedData : () => scriptData ?? locateLanguagesData(switchTo, [switchTo]);
  const read = await attempt(detection.quarterTurn, targetLang, targetData);
  const baseOrientation: OcrOrientation =
    switchTo === null ? detection.orientation : { ...detection.orientation, languageFromScript: switchTo };
  let bestRead = read;
  let bestOrientation = baseOrientation;
  if (detection.quarterTurn === 0 && isPredominantlySideways(read.result, targetLang)) {
    const inferredTurn = inferDominantQuarterTurn(read.result, targetLang);
    if (inferredTurn !== null) {
      signal?.throwIfAborted();
      const retried = await attempt(inferredTurn, targetLang, targetData);
      if (readingQuality(retried.result) >= readingQuality(read.result) - OSD_MIN_QUALITY_GAIN) {
        bestRead = retried;
        bestOrientation = {
          ...baseOrientation,
          status: 'applied',
          rotationApplied: inferredTurn,
          suggestedRotation: baseOrientation.suggestedRotation ?? inferredTurn,
        };
      }
    }
  }
  const verticalFallback = await tryKoreanVerticalFallback({
    first: read,
    requestedLanguage: targetLang,
    osdQuarterTurn: detection.quarterTurn,
    currentBest: bestRead,
    signal,
    attempt,
  });
  if (verticalFallback) return finish(verticalFallback, baseOrientation);
  return finish(bestRead, bestOrientation);
}

async function tryOrientationRetry(params: {
  imageBuffer: OcrImageInput;
  requested: { auto: boolean };
  requestedLanguage: string;
  requestedData: () => LanguageData;
  detectOrientation: boolean | undefined;
  sideways: boolean;
  signal: AbortSignal | undefined;
  first: RecognizedPage;
  attempt: (quarterTurn: OcrQuarterTurn, tesseractLang: string, languageData: () => LanguageData) => Promise<RecognizedPage>;
  finish: (page: RecognizedPage, orientation: OcrOrientation) => RecognizedPage;
}): Promise<RecognizedPage> {
  const { imageBuffer, requested, requestedLanguage, requestedData, detectOrientation, sideways, signal, first, attempt, finish } = params;
  signal?.throwIfAborted();
  const detection = await detectPageOrientation(imageBuffer, detectOrientation === true, signal);
  signal?.throwIfAborted();
  const { switchTo, scriptData } = resolveScriptSwitch(requested, requestedLanguage, detection.orientation);
  let effectiveTurn: OcrQuarterTurn = detection.quarterTurn;
  if (effectiveTurn === 0 && sideways && detection.orientation.status !== 'unavailable') {
    effectiveTurn = inferDominantQuarterTurn(first.result, requestedLanguage) ?? 0;
  }
  if (effectiveTurn === 0 && switchTo === null) {
    const verticalFallback = await tryKoreanVerticalFallback({
      first,
      requestedLanguage,
      osdQuarterTurn: detection.quarterTurn,
      currentBest: first,
      signal,
      attempt,
    });
    return finish(verticalFallback ?? first, detection.orientation);
  }
  let second: RecognizedPage;
  try {
    second = await attempt(
      effectiveTurn,
      switchTo ?? requestedLanguage,
      switchTo === null ? requestedData : () => scriptData ?? locateLanguagesData(switchTo, [switchTo])
    );
  } catch (err) {
    rethrowSandboxUnavailable(err);
    if (detectOrientation === true || signal?.aborted) throw err;
    return finish(first, { ...detection.orientation, status: 'unavailable', rotationApplied: 0 });
  }
  const uprightQuality = readingQuality(second.result);
  const firstQuality = readingQuality(first.result);
  const sidewaysTurnRestored =
    sideways &&
    effectiveTurn !== 0 &&
    uprightQuality >= firstQuality - OSD_MIN_QUALITY_GAIN;
  const keepSecond = uprightQuality >= firstQuality + OSD_MIN_QUALITY_GAIN || sidewaysTurnRestored;
  const currentBest = keepSecond ? second : first;
  const verticalFallback = await tryKoreanVerticalFallback({
    first,
    requestedLanguage,
    osdQuarterTurn: detection.quarterTurn,
    currentBest,
    signal,
    attempt,
  });
  if (verticalFallback) return finish(verticalFallback, detection.orientation);
  if (keepSecond) {
    const appliedOrientation: OcrOrientation =
      effectiveTurn !== 0 && detection.quarterTurn === 0
        ? {
            ...detection.orientation,
            status: 'applied',
            rotationApplied: effectiveTurn,
            suggestedRotation: detection.orientation.suggestedRotation ?? effectiveTurn,
          }
        : detection.orientation;
    return finish(second, switchTo === null ? appliedOrientation : { ...appliedOrientation, languageFromScript: switchTo });
  }
  return finish(first, { ...detection.orientation, status: 'not-better', rotationApplied: 0 });
}

/** Reads the page with the ONNX engine in its helper process, as submitted (EXIF turn applied, then `quarterTurn`). */
async function recognizeOnnxAttempt(
  imageBuffer: OcrImageInput,
  language: string,
  recognizer: OnnxRecognizer,
  quarterTurn: OcrQuarterTurn,
  signal?: AbortSignal,
  precheckedHeader?: Metadata
): Promise<RecognizedPage> {
  const result = await recognizePageWithOnnxHelper(imageBuffer, {
    language,
    recognizer,
    quarterTurn,
    recoverSpaces: onnxRecognizerRecoverSpaces(recognizer),
    detectorMaxSide: ONNX_PRODUCT_DETECTOR_MAX_SIDE,
    precheckedHeader,
    signal,
  });
  return { result, enginePath: 'onnx' };
}

/** Detection demanded for every page needs its data now, not after the first page was read. */
function assertOrientationDetectable(): void {
  if (!locateLanguageData(OSD_LANGUAGE)) {
    throw new OcrEngineUnavailableError(
      `Orientation detection needs the '${OSD_LANGUAGE}' OCR data (${OSD_LANGUAGE}.traineddata), which is not available locally.`
    );
  }
}

async function recognizeAttempt(attempt: RecognitionAttempt): Promise<RecognizedPage> {
  const { steps, signal } = attempt;
  const koreanNeural =
    includesKoreanLanguage(attempt.tesseractLang) &&
    (attempt.enginePath === 'neural' || attempt.enginePath === undefined);
  const preprocessCache: OcrPreprocessCache = {};
  const plain = await readPreparedPage(attempt, { ...steps, binarize: false }, preprocessCache);
  const koreanAlternativeNeeded =
    koreanNeural &&
    shouldEvaluateKoreanNeuralAlternative(
      plain.page.result,
      plain.page.enginePath,
      plain.prepared.geometry.outputWidth
    );
  const qualityTrigger = koreanNeural ? KOREAN_ALTERNATIVE_TRIGGER_QUALITY : OCR_ALTERNATIVE_TRIGGER_QUALITY;
  const needed =
    koreanAlternativeNeeded ||
    plain.prepared.unevenBackground >= OCR_UNEVEN_BACKGROUND_RATIO ||
    readingQuality(plain.page.result) < qualityTrigger;
  if (!needed) {
    const tesseractQuality = tesseractPageQuality(plain);
    if (attempt.onnxSecondReading && plain.uncoveredRuledTable) {
      const onnxPage = await readSecondTimeWithOnnx(() => attempt.onnxSecondReading!(plain.prepared.hasInk), plain.page, signal);
      if (onnxPage) return { ...onnxPage, tesseractQuality, tesseractResult: plain.page.result };
    }
    return { ...plain.page, tesseractQuality };
  }
  // When plain Tesseract (PSM 3 + PSM 6) found zero words on a full-size page and ONNX is available, probe the
  // rotation-invariant detector before running expensive binarized alternatives so pure photo/graphic pages exit fast.
  let cachedOnnx: RecognizedPage | null = null;
  let onnxProbed = false;
  if (plain.page.result.wordCount === 0 && attempt.onnxSecondReading) {
    cachedOnnx = await probeOnnxSecondReading(() => attempt.onnxSecondReading!(plain.prepared.hasInk), signal);
    onnxProbed = true;
    if (isConfirmedEmptyOnnxReading(cachedOnnx)) {
      return { ...plain.page, tesseractQuality: tesseractPageQuality(plain), noTextDetected: true };
    }
  }
  const alternatives: OcrPreprocessSteps[] = [];
  if (plain.prepared.applied.rescale) alternatives.push({ ...steps, rescale: false, binarize: false });
  if (steps.binarize && plain.prepared.binarizable && plain.prepared.sourceBitonal !== true) alternatives.push(steps);
  let best = plain;
  const scorePage = (entry: { page: RecognizedPage; prepared: OcrPreprocessResult }): number =>
    koreanNeural
      ? scoreKoreanNeuralCandidate(
          entry.page.result,
          entry.page.enginePath,
          entry.prepared.geometry.outputWidth
        )
      : readingEvidence(entry.page.result);
  let bestEvidence = scorePage(plain);
  for (const alternative of alternatives) {
    signal?.throwIfAborted();
    const candidate = await readPreparedPage(attempt, alternative, preprocessCache);
    const evidence = scorePage(candidate);
    const better = koreanNeural
      ? evidence >= bestEvidence * OCR_ALTERNATIVE_MIN_EVIDENCE_GAIN
      : isBetterAlternativeCandidate(
          evidence,
          bestEvidence,
          candidate.page.result.confidence,
          best.page.result.confidence
        );
    if (better) {
      best = candidate;
      bestEvidence = evidence;
    }
  }
  const tesseractQuality = tesseractPageQuality(best);
  // What Tesseract's two preparations could not repair (a page of noise, handwriting, or a table it cannot segment) is read by the ONNX engine.
  const allowRescue =
    attempt.onnxSecondReading !== undefined &&
    (attempt.onnxSecondSingleLineOnly !== true || allowsSingleLineOnlyRescue(best));
  if (
    allowRescue &&
    (readingQuality(best.page.result) < OCR_ONNX_RESCUE_QUALITY || best.uncoveredRuledTable)
  ) {
    const onnxPage = onnxProbed
      ? selectBetterOnnxReading(cachedOnnx, best.page)
      : await readSecondTimeWithOnnx(() => attempt.onnxSecondReading!(best.prepared.hasInk), best.page, signal);
    if (onnxPage) return { ...onnxPage, tesseractQuality, tesseractResult: best.page.result };
  }
  return { ...best.page, tesseractQuality };
}

async function probeOnnxSecondReading(read: () => Promise<RecognizedPage | null>, signal?: AbortSignal): Promise<RecognizedPage | null> {
  signal?.throwIfAborted();
  try {
    return await read();
  } catch (err) {
    rethrowSandboxUnavailable(err);
    // The second reading is an extra: whatever the engine could not do (it is not installed, the helper was lost, its queue is full), the
    // Tesseract reading stands. A job that was aborted and an error that is not the engine's still end the page.
    if (signal?.aborted || !(err instanceof OcrEngineUnavailableError)) throw err;
    if (err instanceof OnnxOcrUnavailableError || err instanceof OnnxOcrFailedError) sayOnnxFallbackOnce(err);
    return null;
  }
}

/**
 * The ONNX reading of a page that Tesseract read poorly, or null when it is not better or the engine cannot be used. The ONNX engine reads
 * noisy pages, tables and low-resolution scans that Tesseract reads badly, and its reading is kept only when it recognizes at least as much
 * confident text as Tesseract's.
 */
async function readSecondTimeWithOnnx(read: () => Promise<RecognizedPage | null>, tesseract: RecognizedPage, signal?: AbortSignal): Promise<RecognizedPage | null> {
  return selectBetterOnnxReading(await probeOnnxSecondReading(read, signal), tesseract);
}

