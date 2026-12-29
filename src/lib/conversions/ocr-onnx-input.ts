import type { Metadata } from 'sharp';
import { readConfigVar } from '../config';
import { ConversionFailedError, OcrEngineUnavailableError } from '../types';
import { assertEncodedImageWithinLimit, openLimitedSharp, rethrowInputPixelLimit } from './image-input-limits';
import { isDarkBackgroundRgb } from './ocr-config';
import { mapOcrResultToSource, type OcrGeometry } from './ocr-geometry';
import { flattenUnevenIlluminationRgb } from './ocr-preprocess';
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

/**
 * Decodes a page for the recognizer: EXIF turn applied, flattened with contrast-aware background, reduced when it holds
 * more than `maxPixels`, and a copy scaled into the detector's range. This is the part that reads the untrusted file,
 * so the process that runs the models never sees an encoded image.
 */
export async function prepareOnnxInput(imageBuffer: Buffer, options: OnnxPrepareOptions = {}): Promise<OnnxPageInput> {
  try {
    if (options.precheckedHeader === undefined) {
      await assertEncodedImageWithinLimit(imageBuffer);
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
    const plan = planDetectorSize(width, height, options.detectorMinSide ?? ONNX_DETECTOR_MIN_SIDE, options.detectorMaxSide ?? ONNX_DETECTOR_MAX_SIDE);
    const resized = await openLimitedSharp(Buffer.from(rgb.buffer, rgb.byteOffset, rgb.length), { raw: { width, height, channels: 3 } })
      .resize(plan.width, plan.height, { fit: 'fill' })
      .raw()
      .toBuffer();
    return {
      width,
      height,
      rgb,
      detector: { width: plan.width, height: plan.height, rgb: new Uint8Array(resized.buffer, resized.byteOffset, resized.length) },
      geometry,
    };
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
export async function recognizePageOnnx(imageBuffer: Buffer, options: OnnxOcrOptions & OnnxPrepareOptions = {}): Promise<OcrResult> {
  const modelDir = options.modelDir ?? readConfigVar(ONNX_OCR_MODEL_DIR_ENV);
  if (!modelDir) throw new OcrEngineUnavailableError('The ONNX OCR engine needs a model directory.');
  const input = await prepareOnnxInput(imageBuffer, options);
  options.signal?.throwIfAborted();
  const result = await recognizeOnnxInput(input, options);
  return input.geometry ? mapOcrResultToSource(result, input.geometry) : result;
}
