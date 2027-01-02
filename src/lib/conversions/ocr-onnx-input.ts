import type { Metadata } from 'sharp';
import { readConfigVar } from '../config';
import { ConversionFailedError, OcrEngineUnavailableError } from '../types';
import { assertEncodedImageWithinLimit, assertInputPixels, openLimitedSharp, rethrowInputPixelLimit } from './image-input-limits';
import { isDarkBackgroundGray, isDarkBackgroundRgb } from './ocr-config';
import { mapOcrResultToSource, type OcrGeometry } from './ocr-geometry';
import {
  flattenUnevenIlluminationGray,
  flattenUnevenIlluminationRgb,
  invertGrayInPlace,
  isRawGrayPage,
  type OcrImageInput,
} from './ocr-preprocess';
import {
  ONNX_DETECTOR_MAX_SIDE,
  ONNX_DETECTOR_MIN_SIDE,
  ONNX_OCR_MODEL_DIR_ENV,
  planDetectorSize,
  recognizeOnnxInput,
  type OnnxOcrOptions,
  type OnnxPageInput,
} from './ocr-onnx';
import type { OcrResult } from './ocr-pdf-combiner';

/** The most pixels of a page that are kept at full resolution; a larger page is reduced first (a text line is cut to 48 pixels anyway). */
export const ONNX_MAX_PAGE_PIXELS = 16_000_000;
/** Opaque foreground luminance threshold above which transparent images flatten onto black instead of white. */
const LIGHT_INK_LUMINANCE_THRESHOLD = 192;
const OPAQUE_ALPHA_THRESHOLD = 128;
const TRANSPARENT_ALPHA_THRESHOLD = 250;

export interface OnnxPrepareOptions {
  detectorMinSide?: number;
  detectorMaxSide?: number;
  /** Clockwise turn in degrees given to the page after its EXIF turn. */
  quarterTurn?: 0 | 90 | 180 | 270;
  maxPixels?: number;
  /** Encoded image metadata already verified against input pixel limits by the caller. */
  precheckedHeader?: Metadata;
}

interface FlattenedRgb {
  rgb: Uint8Array;
  flattenedLightOnTransparent: boolean;
}

/**
 * Composites RGBA (or greyscale+alpha) pixels onto white by default, or onto black when the image has transparency
 * and its opaque foreground strokes are predominantly light (white text on transparent background).
 */
function flattenToRgb(data: Buffer, width: number, height: number, channels: number): FlattenedRgb {
  const pixelCount = width * height;
  if (channels === 3) {
    return { rgb: new Uint8Array(data.buffer, data.byteOffset, data.length), flattenedLightOnTransparent: false };
  }
  const rgb = new Uint8Array(pixelCount * 3);
  if (channels === 1) {
    for (let i = 0; i < pixelCount; i++) {
      const v = data[i];
      rgb[i * 3] = v;
      rgb[i * 3 + 1] = v;
      rgb[i * 3 + 2] = v;
    }
    return { rgb, flattenedLightOnTransparent: false };
  }
  const hasColor = channels >= 4;
  let hasTransparency = false;
  let opaqueCount = 0;
  let luminanceSum = 0;
  for (let i = 0; i < pixelCount; i++) {
    const base = i * channels;
    const alpha = hasColor ? data[base + 3] : data[base + 1];
    if (alpha < TRANSPARENT_ALPHA_THRESHOLD) hasTransparency = true;
    if (alpha > OPAQUE_ALPHA_THRESHOLD) {
      opaqueCount++;
      luminanceSum += hasColor ? 0.299 * data[base] + 0.587 * data[base + 1] + 0.114 * data[base + 2] : data[base];
    }
  }
  const flattenedLightOnTransparent =
    hasTransparency && opaqueCount > 0 && luminanceSum / opaqueCount > LIGHT_INK_LUMINANCE_THRESHOLD;
  const bg = flattenedLightOnTransparent ? 0 : 255;
  for (let i = 0; i < pixelCount; i++) {
    const base = i * channels;
    const alpha = hasColor ? data[base + 3] : data[base + 1];
    const invAlpha = 255 - alpha;
    const r = data[base];
    const g = hasColor ? data[base + 1] : r;
    const b = hasColor ? data[base + 2] : r;
    rgb[i * 3] = Math.round((r * alpha + bg * invAlpha) / 255);
    rgb[i * 3 + 1] = Math.round((g * alpha + bg * invAlpha) / 255);
    rgb[i * 3 + 2] = Math.round((b * alpha + bg * invAlpha) / 255);
  }
  return { rgb, flattenedLightOnTransparent };
}

function invertRgbInPlace(rgb: Uint8Array): void {
  for (let i = 0; i < rgb.length; i++) rgb[i] = 255 - rgb[i];
}

async function buildDetectorAndFinalizeInput(params: {
  pixels: Uint8Array;
  width: number;
  height: number;
  channels: 1 | 3;
  sourceWidth: number;
  sourceHeight: number;
  quarterTurnDegrees: 0 | 90 | 180 | 270;
  options: OnnxPrepareOptions;
}): Promise<OnnxPageInput> {
  const { pixels, width, height, channels, sourceWidth, sourceHeight, quarterTurnDegrees, options } = params;
  const geometry: OcrGeometry = {
    sourceWidth,
    sourceHeight,
    ...(quarterTurnDegrees !== 0 ? { quarterTurnDegrees } : {}),
    scaledWidth: width,
    scaledHeight: height,
    outputWidth: width,
    outputHeight: height,
    rotationDegrees: 0,
  };
  const plan = planDetectorSize(
    width,
    height,
    options.detectorMinSide ?? ONNX_DETECTOR_MIN_SIDE,
    options.detectorMaxSide ?? ONNX_DETECTOR_MAX_SIDE
  );
  let pipe = openLimitedSharp(Buffer.from(pixels.buffer, pixels.byteOffset, pixels.length), {
    raw: { width, height, channels },
  }).resize(plan.width, plan.height, { fit: 'fill' });
  if (channels === 1) pipe = pipe.toColourspace('b-w');
  const resized = await pipe.raw().toBuffer();
  return {
    width,
    height,
    channels,
    rgb: pixels,
    detector: { width: plan.width, height: plan.height, rgb: new Uint8Array(resized.buffer, resized.byteOffset, resized.length) },
    geometry,
  };
}

async function prepareGrayscaleOnnxInput(
  initialGray: Uint8Array,
  orientedWidth: number,
  orientedHeight: number,
  sharedSourceBuffer: boolean,
  options: OnnxPrepareOptions
): Promise<OnnxPageInput> {
  const quarterTurnDegrees = options.quarterTurn ?? 0;
  const sideways = quarterTurnDegrees === 90 || quarterTurnDegrees === 270;
  const sourceWidth = sideways ? orientedHeight : orientedWidth;
  const sourceHeight = sideways ? orientedWidth : orientedHeight;
  let gray = initialGray;
  let width = orientedWidth;
  let height = orientedHeight;
  let ownsBuffer = !sharedSourceBuffer;

  if (isDarkBackgroundGray(gray, width, height)) {
    if (!ownsBuffer) {
      gray = new Uint8Array(gray);
      ownsBuffer = true;
    }
    invertGrayInPlace(gray);
  }
  const maxPixels = options.maxPixels ?? ONNX_MAX_PAGE_PIXELS;
  if (width * height > maxPixels) {
    const scale = Math.sqrt(maxPixels / (width * height));
    const reduced = await openLimitedSharp(Buffer.from(gray.buffer, gray.byteOffset, gray.length), {
      raw: { width, height, channels: 1 },
    })
      .resize(Math.max(1, Math.floor(width * scale)), Math.max(1, Math.floor(height * scale)), { fit: 'fill' })
      .toColourspace('b-w')
      .raw()
      .toBuffer({ resolveWithObject: true });
    gray = new Uint8Array(reduced.data.buffer, reduced.data.byteOffset, reduced.data.length);
    width = reduced.info.width;
    height = reduced.info.height;
    ownsBuffer = true;
  }
  if (!ownsBuffer) {
    gray = new Uint8Array(gray);
    ownsBuffer = true;
  }
  flattenUnevenIlluminationGray(gray, width, height);
  return buildDetectorAndFinalizeInput({
    pixels: gray,
    width,
    height,
    channels: 1,
    sourceWidth,
    sourceHeight,
    quarterTurnDegrees,
    options,
  });
}

/**
 * Decodes a page for the recognizer: EXIF turn applied, flattened with contrast-aware background, reduced when it holds
 * more than `maxPixels`, and a copy scaled into the detector's range. Keeps 1-channel grayscale inputs at `channels: 1`
 * across the IPC pipe (cutting payload 3x) while preserving 3-channel RGB for colour/alpha images.
 */
export async function prepareOnnxInput(imageBuffer: OcrImageInput, options: OnnxPrepareOptions = {}): Promise<OnnxPageInput> {
  try {
    if (isRawGrayPage(imageBuffer)) {
      assertInputPixels(imageBuffer.width, imageBuffer.height);
      if (options.quarterTurn) {
        const turned = await openLimitedSharp(imageBuffer.pixels, {
          raw: { width: imageBuffer.width, height: imageBuffer.height, channels: 1 },
        })
          .rotate(options.quarterTurn)
          .toColourspace('b-w')
          .raw()
          .toBuffer({ resolveWithObject: true });
        return await prepareGrayscaleOnnxInput(
          new Uint8Array(turned.data.buffer, turned.data.byteOffset, turned.data.length),
          turned.info.width,
          turned.info.height,
          false,
          options
        );
      }
      return await prepareGrayscaleOnnxInput(
        new Uint8Array(imageBuffer.pixels.buffer, imageBuffer.pixels.byteOffset, imageBuffer.pixels.byteLength),
        imageBuffer.width,
        imageBuffer.height,
        true,
        options
      );
    }

    const header = options.precheckedHeader ?? (await assertEncodedImageWithinLimit(imageBuffer));
    const isOpaqueGrayscale = (header.space === 'b-w' || header.space === 'grey16') && !header.hasAlpha;
    if (isOpaqueGrayscale) {
      let pipeline = openLimitedSharp(imageBuffer).autoOrient();
      if (options.quarterTurn) pipeline = pipeline.rotate(options.quarterTurn);
      const { data, info } = await pipeline.toColourspace('b-w').raw().toBuffer({ resolveWithObject: true });
      if (info.channels === 1) {
        return await prepareGrayscaleOnnxInput(
          new Uint8Array(data.buffer, data.byteOffset, data.length),
          info.width,
          info.height,
          false,
          options
        );
      }
    }

    let pipeline = openLimitedSharp(imageBuffer).autoOrient();
    if (options.quarterTurn) pipeline = pipeline.rotate(options.quarterTurn);
    const { data, info } = await pipeline.toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
    const orientedWidth = info.width;
    const orientedHeight = info.height;
    const quarterTurnDegrees = options.quarterTurn ?? 0;
    const sideways = quarterTurnDegrees === 90 || quarterTurnDegrees === 270;
    const sourceWidth = sideways ? orientedHeight : orientedWidth;
    const sourceHeight = sideways ? orientedWidth : orientedHeight;
    const flattened = flattenToRgb(data, orientedWidth, orientedHeight, info.channels);
    let rgb = flattened.rgb;
    let width = orientedWidth;
    let height = orientedHeight;
    // Normalize opaque white-on-black dark-mode screenshots and negative scans to dark-on-light for ONNX det/rec.
    if (!flattened.flattenedLightOnTransparent && isDarkBackgroundRgb(rgb, width, height)) {
      invertRgbInPlace(rgb);
    }
    const maxPixels = options.maxPixels ?? ONNX_MAX_PAGE_PIXELS;
    if (width * height > maxPixels) {
      const scale = Math.sqrt(maxPixels / (width * height));
      const reduced = await openLimitedSharp(Buffer.from(rgb.buffer, rgb.byteOffset, rgb.length), { raw: { width, height, channels: 3 } })
        .resize(Math.max(1, Math.floor(width * scale)), Math.max(1, Math.floor(height * scale)), { fit: 'fill' })
        .raw()
        .toBuffer({ resolveWithObject: true });
      rgb = new Uint8Array(reduced.data.buffer, reduced.data.byteOffset, reduced.data.length);
      width = reduced.info.width;
      height = reduced.info.height;
    }
    // Clean-room Leptonica tile-smoothed illumination flattening on shadowed light-paper photos (0 ms on flat/colorful scenes).
    if (!flattened.flattenedLightOnTransparent) {
      flattenUnevenIlluminationRgb(rgb, width, height);
    }
    return await buildDetectorAndFinalizeInput({
      pixels: rgb,
      width,
      height,
      channels: 3,
      sourceWidth,
      sourceHeight,
      quarterTurnDegrees,
      options,
    });
  } catch (err) {
    rethrowInputPixelLimit(err);
    if (err instanceof OcrEngineUnavailableError || err instanceof ConversionFailedError) throw err;
    throw new ConversionFailedError('Invalid image: the OCR input could not be decoded.');
  }
}

/**
 * Recognizes one page with the ONNX detector and recognizer. Boxes are mapped back to the pixels of the page as
 * displayed (EXIF turn applied), undoing any `quarterTurn` or >16 MP downscale.
 */
export async function recognizePageOnnx(imageBuffer: OcrImageInput, options: OnnxOcrOptions & OnnxPrepareOptions = {}): Promise<OcrResult> {
  const modelDir = options.modelDir ?? readConfigVar(ONNX_OCR_MODEL_DIR_ENV);
  if (!modelDir) throw new OcrEngineUnavailableError('The ONNX OCR engine needs a model directory.');
  const input = await prepareOnnxInput(imageBuffer, options);
  options.signal?.throwIfAborted();
  const result = await recognizeOnnxInput(input, options);
  return input.geometry ? mapOcrResultToSource(result, input.geometry) : result;
}
