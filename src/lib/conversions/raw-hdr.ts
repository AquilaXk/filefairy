import zlib from 'node:zlib';
import sharp from 'sharp';
import { HDR_FLOAT_PIXEL_BUDGET, assertEncodedImageWithinLimit, openLimitedSharp } from './image-input-limits';
import {
  ConversionFailedError,
  ConversionOptions,
  UnsupportedRawCompressionError,
  InvalidRawSensorError,
} from '../types';
import {
  BayerPattern,
  BayerSensorData,
  invert3x3,
  multiply3x3,
  interpolateDualIlluminantColorMatrix,
  XYZ_D50_TO_SRGB_MATRIX,
  applyIec61966SrgbGamma,
  inverseIec61966SrgbGamma,
  decodeLosslessJpegStrip,
  validateBayerSensorCalibration,
} from './image';
import { demosaicAmazeBayerCfa, demosaicAhdBayerCfa } from './raw-demosaic';
import { demosaicRcdBayerCfa } from './raw-rcd-demosaic';

export { demosaicRcdBayerCfa };

// ============================================================================
// Standard CIE Color Transformation Matrices & Chromatic Adaptation
// ============================================================================

/**
 * Bradford chromatic adaptation matrix mapping D50 white point to D65.
 */
export const BRADFORD_D50_TO_D65_MATRIX: [number, number, number, number, number, number, number, number, number] = [
  0.9555766, -0.0230393, 0.0631636,
  -0.0282895, 1.0099416, 0.0210077,
  0.0122982, -0.0204830, 1.3299098,
];

/**
 * CIE 1931 XYZ (D65 white point) to ITU-R BT.709 / sRGB linear matrix.
 */
export const XYZ_D65_TO_SRGB_MATRIX: [number, number, number, number, number, number, number, number, number] = [
  3.2404542, -1.5371385, -0.4985314,
  -0.9692660, 1.8760108, 0.0415560,
  0.0556434, -0.2040259, 1.0572252,
];

/**
 * CIE 1931 XYZ (D65 white point) to Display P3 (D65) linear matrix.
 */
export const XYZ_D65_TO_DISPLAY_P3_MATRIX: [number, number, number, number, number, number, number, number, number] = [
  2.4934969, -0.9313836, -0.4027108,
  -0.8294890, 1.7626641, 0.0236247,
  0.0358458, -0.0761724, 0.9568845,
];

/**
 * CIE 1931 XYZ (D65 white point) to ITU-R BT.2020 (D65) linear matrix.
 */
export const XYZ_D65_TO_REC2020_MATRIX: [number, number, number, number, number, number, number, number, number] = [
  1.7166512, -0.3556708, -0.2533663,
  -0.6666844, 1.6164812, 0.0157685,
  0.0176399, -0.0427706, 0.9421031,
];

const OETF_LUT_MAX = 65535;
const OETF_LUT_SIZE = OETF_LUT_MAX + 1;
const SRGB_OETF_TOE = 0.0031308;
const SRGB_OETF_SLOPE = 12.92;
const REC2020_OETF_BETA = 0.018053968510807;
const REC2020_OETF_SLOPE = 4.5;

let cachedSrgbU8ToLinear: Float32Array | null = null;
let cachedSrgbOetfLut: Float32Array | null = null;
let cachedRec2020OetfLut: Float32Array | null = null;

function getSrgbU8ToLinear(): Float32Array {
  if (cachedSrgbU8ToLinear !== null) return cachedSrgbU8ToLinear;
  const lut = new Float32Array(256);
  for (let i = 0; i < 256; i++) lut[i] = inverseIec61966SrgbGamma(i / 255.0);
  cachedSrgbU8ToLinear = lut;
  return lut;
}

function getSrgbOetfLut(): Float32Array {
  if (cachedSrgbOetfLut !== null) return cachedSrgbOetfLut;
  // Extra guard entry keeps `lut[idx + 1]` in bounds even if `v * OETF_LUT_MAX` rounds up to `OETF_LUT_MAX`.
  const lut = new Float32Array(OETF_LUT_SIZE + 1);
  for (let i = 0; i < OETF_LUT_SIZE; i++) lut[i] = applyIec61966SrgbGamma(i / OETF_LUT_MAX);
  lut[OETF_LUT_SIZE] = lut[OETF_LUT_MAX];
  cachedSrgbOetfLut = lut;
  return lut;
}

function getRec2020OetfLut(): Float32Array {
  if (cachedRec2020OetfLut !== null) return cachedRec2020OetfLut;
  const lut = new Float32Array(OETF_LUT_SIZE + 1);
  for (let i = 0; i < OETF_LUT_SIZE; i++) lut[i] = applyRec2020Oetf(i / OETF_LUT_MAX);
  lut[OETF_LUT_SIZE] = lut[OETF_LUT_MAX];
  cachedRec2020OetfLut = lut;
  return lut;
}

function evalOetfLut(v: number, lut: Float32Array, toe: number, slope: number): number {
  if (!(v > 0)) return 0;
  if (v >= 1) return 1;
  if (v < toe) return slope * v;
  const scaled = v * OETF_LUT_MAX;
  const idx = scaled | 0;
  const frac = scaled - idx;
  return lut[idx] + (lut[idx + 1] - lut[idx]) * frac;
}

/**
 * Applies ITU-R BT.2020 standard Opto-Electronic Transfer Function (OETF).
 */
export function applyRec2020Oetf(v: number): number {
  const clamped = Math.max(0, Math.min(1, v));
  const alpha = 1.09929682680944;
  const beta = 0.018053968510807;
  if (clamped < beta) {
    return 4.5 * clamped;
  }
  return alpha * Math.pow(clamped, 0.45) - (alpha - 1.0);
}

// ============================================================================
// Planckian Locus & White Balance Calculation
// ============================================================================

/**
 * Calculates CIE 1931 (x, y) chromaticity coordinates on the Planckian locus or
 * CIE daylight locus for a given correlated color temperature (CCT in Kelvin)
 * and optional green-magenta tint (-100 to +100).
 */
export function kelvinAndTintToXy(kelvin: number, tint: number = 0): { x: number; y: number } {
  const T = Math.max(1667, Math.min(25000, kelvin));
  let x: number;

  if (T <= 4000) {
    x =
      -0.2661239 * (1e9 / (T * T * T)) -
      0.234358 * (1e6 / (T * T)) +
      0.8776956 * (1e3 / T) +
      0.17991;
  } else if (T <= 7000) {
    x =
      -4.607 * (1e9 / (T * T * T)) +
      2.9678 * (1e6 / (T * T)) +
      0.09911 * (1e3 / T) +
      0.244063;
  } else {
    x =
      -2.0064 * (1e9 / (T * T * T)) +
      1.9018 * (1e6 / (T * T)) +
      0.24748 * (1e3 / T) +
      0.23704;
  }

  let y = -3.0 * x * x + 2.87 * x - 0.275;

  // Apply tint shift in CIE 1960 UCS along the iso-temperature line (green-magenta axis)
  if (tint !== 0) {
    const denom = -2.0 * x + 12.0 * y + 3.0;
    if (denom > 1e-6) {
      const u = (4.0 * x) / denom;
      const v = (6.0 * y) / denom;
      // Perpendicular shift: positive tint shifts towards magenta (-v), negative towards green (+v)
      const vPrime = Math.max(0.01, Math.min(0.6, v - tint * 0.0005));
      const denomBack = 2.0 * u - 8.0 * vPrime + 4.0;
      if (Math.abs(denomBack) > 1e-6) {
        x = (3.0 * u) / denomBack;
        y = (2.0 * vPrime) / denomBack;
      }
    }
  }

  return { x: Math.max(0.01, Math.min(0.9, x)), y: Math.max(0.01, Math.min(0.9, y)) };
}

/**
 * Calculates white balance channel multipliers [rGain, gGain, bGain] from Kelvin and Tint
 * using the camera color matrix or forward matrix.
 */
export function calculatePlanckianWhiteBalance(
  kelvin: number,
  tint: number = 0,
  cameraMatrix?: [number, number, number, number, number, number, number, number, number] | null
): [number, number, number] {
  const { x, y } = kelvinAndTintToXy(kelvin, tint);
  // Chromaticity (x, y) to XYZ with Y = 1.0
  const X = x / y;
  const Y = 1.0;
  const Z = (1.0 - x - y) / y;

  let rCam: number;
  let gCam: number;
  let bCam: number;

  if (cameraMatrix) {
    // cameraMatrix maps XYZ to Camera
    rCam = cameraMatrix[0] * X + cameraMatrix[1] * Y + cameraMatrix[2] * Z;
    gCam = cameraMatrix[3] * X + cameraMatrix[4] * Y + cameraMatrix[5] * Z;
    bCam = cameraMatrix[6] * X + cameraMatrix[7] * Y + cameraMatrix[8] * Z;
  } else {
    // Fallback to standard sRGB mapping
    rCam = 3.2404542 * X - 1.5371385 * Y - 0.4985314 * Z;
    gCam = -0.969266 * X + 1.8760108 * Y + 0.041556 * Z;
    bCam = 0.0556434 * X - 0.2040259 * Y + 1.0572252 * Z;
  }

  const rSafe = rCam > 1e-4 ? rCam : 1.0;
  const gSafe = gCam > 1e-4 ? gCam : 1.0;
  const bSafe = bCam > 1e-4 ? bCam : 1.0;

  // White balance multipliers are the reciprocal of the camera response to the illuminant
  const rGain = 1.0 / rSafe;
  const gGain = 1.0 / gSafe;
  const bGain = 1.0 / bSafe;

  // Normalize so green gain is 1.0
  return [rGain / gGain, 1.0, bGain / gGain];
}

// ============================================================================
// Highlight Reconstruction (Clip-Ratio-Based Recovery)
// ============================================================================

/**
 * Clip-ratio-based highlight reconstruction.
 * Eliminates magenta highlight casts by recovering clipped channels from
 * unclipped channels using local luminance ratios and white balance relationships.
 */
export function applyHighlightReconstruction(
  rgb: Float32Array,
  width: number,
  height: number,
  whiteBalance: [number, number, number] = [1.0, 1.0, 1.0],
  clipThreshold: number = 0.98
): Float32Array {
  const totalPixels = width * height;
  const [wbR, wbG, wbB] = whiteBalance;

  for (let i = 0; i < totalPixels; i++) {
    const idx = i * 3;
    let r = rgb[idx];
    let g = rgb[idx + 1];
    let b = rgb[idx + 2];

    const rClipped = r >= clipThreshold;
    const gClipped = g >= clipThreshold;
    const bClipped = b >= clipThreshold;

    // Only reconstruct if at least one channel is clipped and at least one is unclipped
    if ((rClipped || gClipped || bClipped) && !(rClipped && gClipped && bClipped)) {
      let unclippedSum = 0;
      let unclippedWeight = 0;

      if (!rClipped && wbR > 0) {
        unclippedSum += r / wbR;
        unclippedWeight += 1;
      }
      if (!gClipped && wbG > 0) {
        unclippedSum += g / wbG;
        unclippedWeight += 1;
      }
      if (!bClipped && wbB > 0) {
        unclippedSum += b / wbB;
        unclippedWeight += 1;
      }

      if (unclippedWeight > 0) {
        const estimatedRadiance = unclippedSum / unclippedWeight;

        if (rClipped) {
          const rEst = estimatedRadiance * wbR;
          r = Math.max(r, rEst);
        }
        if (gClipped) {
          const gEst = estimatedRadiance * wbG;
          g = Math.max(g, gEst);
        }
        if (bClipped) {
          const bEst = estimatedRadiance * wbB;
          b = Math.max(b, bEst);
        }

        rgb[idx] = r;
        rgb[idx + 1] = g;
        rgb[idx + 2] = b;
      }
    }
  }

  return rgb;
}

// ============================================================================
// Complete Float32 Linear Color Pipeline
// ============================================================================

/**
 * Complete Float32 normalized sensor pipeline:
 * 1. Black level subtraction -> white level normalization to [0.0, 1.0].
 * 2. White balance application prior to clipping (derived from AsShotNeutral, WB, or Kelvin/Tint).
 * 3. Highlight reconstruction (clip-ratio-based recovery) eliminating magenta casts.
 * 4. Demosaicing (RCD, AMaZE, or AHD).
 * 5. Color transformation: Camera -> XYZ D50 -> Bradford D65 -> Target Color Space (sRGB, Display P3, Rec.2020) -> Transfer Curve.
 */
function clampToByte(v: number): number {
  if (!(v > 0)) return 0;
  if (v >= 1) return 255;
  return Math.round(v * 255.0);
}

function clampToUint16(v: number): number {
  if (!(v > 0)) return 0;
  if (v >= 1) return 65535;
  return Math.round(v * 65535.0);
}

function applyMatrixAndEncodeOutputs(
  demosaicedFloat: Float32Array,
  matrix: readonly number[],
  rgbFloat: Float32Array,
  rgb8: Buffer,
  rgb16: Uint16Array,
  mode: { totalPixels: number; buildRgb8: boolean; buildRgb16: boolean; isLinear: boolean; isRec2020: boolean }
): void {
  const [m0, m1, m2, m3, m4, m5, m6, m7, m8] = matrix;
  const { totalPixels, buildRgb8, buildRgb16, isLinear, isRec2020 } = mode;
  if (!buildRgb8 && !buildRgb16) {
    for (let i = 0; i < totalPixels; i++) {
      const idx = i * 3;
      const rIn = demosaicedFloat[idx];
      const gIn = demosaicedFloat[idx + 1];
      const bIn = demosaicedFloat[idx + 2];
      rgbFloat[idx] = m0 * rIn + m1 * gIn + m2 * bIn;
      rgbFloat[idx + 1] = m3 * rIn + m4 * gIn + m5 * bIn;
      rgbFloat[idx + 2] = m6 * rIn + m7 * gIn + m8 * bIn;
    }
    return;
  }
  if (isLinear) {
    for (let i = 0; i < totalPixels; i++) {
      const idx = i * 3;
      const rIn = demosaicedFloat[idx];
      const gIn = demosaicedFloat[idx + 1];
      const bIn = demosaicedFloat[idx + 2];
      const rLin = m0 * rIn + m1 * gIn + m2 * bIn;
      const gLin = m3 * rIn + m4 * gIn + m5 * bIn;
      const bLin = m6 * rIn + m7 * gIn + m8 * bIn;
      rgbFloat[idx] = rLin;
      rgbFloat[idx + 1] = gLin;
      rgbFloat[idx + 2] = bLin;
      if (buildRgb8) {
        rgb8[idx] = clampToByte(rLin);
        rgb8[idx + 1] = clampToByte(gLin);
        rgb8[idx + 2] = clampToByte(bLin);
      }
      if (buildRgb16) {
        rgb16[idx] = clampToUint16(rLin);
        rgb16[idx + 1] = clampToUint16(gLin);
        rgb16[idx + 2] = clampToUint16(bLin);
      }
    }
    return;
  }
  const oetfLut = isRec2020 ? getRec2020OetfLut() : getSrgbOetfLut();
  const oetfToe = isRec2020 ? REC2020_OETF_BETA : SRGB_OETF_TOE;
  const oetfSlope = isRec2020 ? REC2020_OETF_SLOPE : SRGB_OETF_SLOPE;
  for (let i = 0; i < totalPixels; i++) {
    const idx = i * 3;
    const rIn = demosaicedFloat[idx];
    const gIn = demosaicedFloat[idx + 1];
    const bIn = demosaicedFloat[idx + 2];
    const rLin = m0 * rIn + m1 * gIn + m2 * bIn;
    const gLin = m3 * rIn + m4 * gIn + m5 * bIn;
    const bLin = m6 * rIn + m7 * gIn + m8 * bIn;
    rgbFloat[idx] = rLin;
    rgbFloat[idx + 1] = gLin;
    rgbFloat[idx + 2] = bLin;
    const rOut = evalOetfLut(rLin, oetfLut, oetfToe, oetfSlope);
    const gOut = evalOetfLut(gLin, oetfLut, oetfToe, oetfSlope);
    const bOut = evalOetfLut(bLin, oetfLut, oetfToe, oetfSlope);
    if (buildRgb8) {
      rgb8[idx] = Math.round(rOut * 255.0);
      rgb8[idx + 1] = Math.round(gOut * 255.0);
      rgb8[idx + 2] = Math.round(bOut * 255.0);
    }
    if (buildRgb16) {
      rgb16[idx] = Math.round(rOut * 65535.0);
      rgb16[idx + 1] = Math.round(gOut * 65535.0);
      rgb16[idx + 2] = Math.round(bOut * 65535.0);
    }
  }
}

function resolveLinearWhiteBalance(
  sensor: BayerSensorData,
  options?: ConversionOptions
): [number, number, number] {
  if (sensor.asShotNeutral && sensor.asShotNeutral.length >= 3) {
    const [nR, nG, nB] = sensor.asShotNeutral;
    if (nR > 0 && nG > 0 && nB > 0) {
      return [1.0 / nR, 1.0 / nG, 1.0 / nB];
    }
  } else if (options?.kelvin || sensor.cctKelvin) {
    const k = options?.kelvin || sensor.cctKelvin || 5500;
    const t = options?.tint || sensor.tint || 0;
    return calculatePlanckianWhiteBalance(k, t, sensor.colorMatrix1 || sensor.colorMatrix);
  }
  return sensor.whiteBalance || [1.0, 1.0, 1.0];
}

function resolveCameraToXyzD50(
  sensor: BayerSensorData,
  options?: ConversionOptions
): [number, number, number, number, number, number, number, number, number] {
  if (sensor.forwardMatrix1) {
    if (sensor.forwardMatrix2) {
      const cct = options?.kelvin || sensor.cctKelvin || 5500;
      return interpolateDualIlluminantColorMatrix(cct, sensor.forwardMatrix1, sensor.forwardMatrix2);
    }
    return sensor.forwardMatrix1;
  }
  if (sensor.colorMatrix1 || sensor.colorMatrix) {
    let cm = sensor.colorMatrix1 || sensor.colorMatrix || [1, 0, 0, 0, 1, 0, 0, 0, 1];
    if (sensor.colorMatrix2) {
      const cct = options?.kelvin || sensor.cctKelvin || 5500;
      cm = interpolateDualIlluminantColorMatrix(cct, cm, sensor.colorMatrix2);
    }
    return invert3x3(cm) || [1, 0, 0, 0, 1, 0, 0, 0, 1];
  }
  return [1, 0, 0, 0, 1, 0, 0, 0, 1];
}

export function processFloat32LinearPipeline(
  sensor: BayerSensorData,
  options?: ConversionOptions,
  outputOptions?: { buildRgb8?: boolean; buildRgb16?: boolean }
): {
  rgbFloat: Float32Array;
  rgb8: Buffer;
  rgb16: Uint16Array;
  width: number;
  height: number;
} {
  const { width, height } = sensor;

  // 1. Resolve white balance multipliers prior to clipping
  const whiteBalance = resolveLinearWhiteBalance(sensor, options);

  // 2. Perform Bayer demosaicing
  const method = options?.demosaicMethod || sensor.demosaicMethod || 'rcd';
  let demosaicedFloat: Float32Array;

  if (method === 'amaze') {
    // Only the linear float planes are used below; the 8-bit gamma buffer would be built and dropped.
    demosaicedFloat = demosaicAmazeBayerCfa(sensor, { buildRgb8: false }).floatData;
  } else if (method === 'ahd') {
    demosaicedFloat = demosaicAhdBayerCfa(sensor, { buildRgb8: false }).floatData;
  } else {
    const rcdResult = demosaicRcdBayerCfa(sensor);
    demosaicedFloat = rcdResult.floatData;
  }

  // 3. Apply White Balance prior to clipping
  const totalPixels = width * height;
  const [wbR, wbG, wbB] = whiteBalance;
  for (let i = 0; i < totalPixels; i++) {
    const idx = i * 3;
    demosaicedFloat[idx] *= wbR;
    demosaicedFloat[idx + 1] *= wbG;
    demosaicedFloat[idx + 2] *= wbB;
  }

  // 4. Highlight reconstruction (clip-ratio-based recovery)
  if (options?.highlightReconstruction !== false) {
    applyHighlightReconstruction(demosaicedFloat, width, height, whiteBalance);
  }

  // 5. Color transformation: Camera -> XYZ -> Target Color Space
  const camToXyzD50 = resolveCameraToXyzD50(sensor, options);

  // XYZ D50 to XYZ D65 via Bradford adaptation
  const camToXyzD65 = multiply3x3(BRADFORD_D50_TO_D65_MATRIX, camToXyzD50);

  // Target Color Space selection
  const targetSpace = options?.targetColorSpace || sensor.targetColorSpace || 'sRGB';
  let xyzToTarget: [number, number, number, number, number, number, number, number, number];
  if (targetSpace === 'display-p3') {
    xyzToTarget = XYZ_D65_TO_DISPLAY_P3_MATRIX;
  } else if (targetSpace === 'rec2020') {
    xyzToTarget = XYZ_D65_TO_REC2020_MATRIX;
  } else {
    // sRGB or linear
    xyzToTarget = XYZ_D65_TO_SRGB_MATRIX;
  }

  const finalColorMatrix = multiply3x3(xyzToTarget, camToXyzD65);
  const buildRgb8 = outputOptions?.buildRgb8 ?? true;
  const buildRgb16 = outputOptions?.buildRgb16 ?? true;
  const rgbFloat = new Float32Array(totalPixels * 3);
  const rgb8 = buildRgb8 ? Buffer.allocUnsafe(totalPixels * 3) : Buffer.alloc(0);
  const rgb16 = buildRgb16 ? new Uint16Array(totalPixels * 3) : new Uint16Array(0);
  const isLinear = targetSpace === 'linear' || sensor.applySrgbGamma === false;
  const isRec2020 = targetSpace === 'rec2020';

  applyMatrixAndEncodeOutputs(demosaicedFloat, finalColorMatrix, rgbFloat, rgb8, rgb16, {
    totalPixels,
    buildRgb8,
    buildRgb16,
    isLinear,
    isRec2020,
  });

  return {
    rgbFloat,
    rgb8,
    rgb16,
    width,
    height,
  };
}

// ============================================================================
// Bit Unpacking for 10/12/14-bit Packed Sensor RAWs
// ============================================================================

export { unpackRawSensorBits } from './raw-hdr-unpack';

// ============================================================================
// IEEE 754 Half-Precision Float16 / Float32 Conversion and the OpenEXR writer
// ============================================================================

// The half conversions (round to nearest even, subnormals) are in float16.ts, the scanline writer with ZIP
// compression in openexr-encode.ts; these re-exports keep the existing import path.
export { float32ToFloat16, float16ToFloat32 } from './float16';
export { encodeOpenExr, encodeOpenExrAsync, type ExrCompression } from './openexr-encode';

// The OpenEXR decoder lives in openexr-decode.ts; this re-export keeps the existing import path.
export { decodeOpenExr, decodeOpenExrAsync } from './openexr-decode';

// ============================================================================
// Ultra HDR JPEG (ISO 21496-1 Gain Map) Container
// ============================================================================

/** Gain map formula offset for SDR and HDR linear values; the Ultra HDR default of 1/64. */
const ULTRA_HDR_DEFAULT_OFFSET = 0.015625;
const ULTRA_HDR_DEFAULT_GAIN_MAP_MAX = 3.0;
const ULTRA_HDR_XMP_DECIMALS = 6;

/** Namespace names are identifiers, never fetched; they are kept without a scheme, as the matching below does. */
const ISO_21496_NAMESPACE_NAME = 'iso.org/iso-21496/-1';
const XMP_NAMESPACE_SCHEME = 'http';
const ISO_21496_NAMESPACE = `${XMP_NAMESPACE_SCHEME}://${ISO_21496_NAMESPACE_NAME}`;
const XMP_PACKET_OPEN = '<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="Adobe XMP Core 7.0-c000 1.000000, 0000/00/00-00:00:00">';
const XMP_PACKET_CLOSE = '</x:xmpmeta>';

/**
 * Builds the XMP packet of the primary image: the Container directory that locates the gain map
 * and the `hdrgm:Version` marker. The gain map parameters live in the gain map image's own XMP.
 */
export function buildIso21496Xmp(gainMapByteLength: number): string {
  return `${XMP_PACKET_OPEN}
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description rdf:about=""
      xmlns:hdrgm="${ISO_21496_NAMESPACE}"
      hdrgm:Version="1.0"/>
    <rdf:Description rdf:about=""
      xmlns:Container="http://ns.google.com/photos/1.0/container/"
      xmlns:Item="http://ns.google.com/photos/1.0/container/item/">
      <Container:Directory>
        <rdf:Seq>
          <rdf:li rdf:parseType="Resource">
            <Item:Mime>image/jpeg</Item:Mime>
            <Item:Semantic>Primary</Item:Semantic>
            <Item:Length>0</Item:Length>
            <Item:Padding>0</Item:Padding>
          </rdf:li>
          <rdf:li rdf:parseType="Resource">
            <Item:Mime>image/jpeg</Item:Mime>
            <Item:Semantic>GainMap</Item:Semantic>
            <Item:Length>${gainMapByteLength}</Item:Length>
            <Item:Padding>0</Item:Padding>
          </rdf:li>
        </rdf:Seq>
      </Container:Directory>
    </rdf:Description>
  </rdf:RDF>
${XMP_PACKET_CLOSE}`;
}

/** Builds the XMP packet stored in the gain map image itself: the ISO 21496-1 gain map parameters. */
export function buildIso21496GainMapXmp(gainMapMax: number = ULTRA_HDR_DEFAULT_GAIN_MAP_MAX): string {
  return `${XMP_PACKET_OPEN}
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description rdf:about=""
      xmlns:hdrgm="${ISO_21496_NAMESPACE}"
      hdrgm:Version="1.0"
      hdrgm:GainMapMin="0.000000"
      hdrgm:GainMapMax="${gainMapMax.toFixed(ULTRA_HDR_XMP_DECIMALS)}"
      hdrgm:Gamma="1.000000"
      hdrgm:OffsetSDR="${ULTRA_HDR_DEFAULT_OFFSET.toFixed(ULTRA_HDR_XMP_DECIMALS)}"
      hdrgm:OffsetHDR="${ULTRA_HDR_DEFAULT_OFFSET.toFixed(ULTRA_HDR_XMP_DECIMALS)}"
      hdrgm:HDRCapacityMin="0.000000"
      hdrgm:HDRCapacityMax="${gainMapMax.toFixed(ULTRA_HDR_XMP_DECIMALS)}"
      hdrgm:BaseRenditionIsHDR="False"/>
  </rdf:RDF>
${XMP_PACKET_CLOSE}`;
}

const JPEG_MARKER_PREFIX = 0xff;
const JPEG_SOI = 0xd8;
const JPEG_EOI = 0xd9;
const JPEG_SOS = 0xda;
const JPEG_APP1 = 0xe1;
const JPEG_APP2 = 0xe2;
const JPEG_TEM = 0x01;
const JPEG_RST_FIRST = 0xd0;
const JPEG_RST_LAST = 0xd7;
const JPEG_MARKER_BYTES = 2;
const JPEG_SEGMENT_HEADER_BYTES = 4;
const JPEG_MIN_STREAM_BYTES = 4;
/** A header with more marker segments than this is rejected; real files hold a few dozen. */
const JPEG_MAX_HEADER_SEGMENTS = 4096;
const UINT16_BYTES = 2;
const UINT32_BYTES = 4;
const XMP_NAMESPACE_ID = Buffer.from('http://ns.adobe.com/xap/1.0/\0', 'ascii');

/** Builds an APP1 XMP segment (marker, length, namespace id, packet) for a JPEG header. */
function buildXmpApp1Segment(xmpPacket: string): Buffer {
  const payload = Buffer.concat([XMP_NAMESPACE_ID, Buffer.from(xmpPacket, 'utf-8')]);
  const segment = Buffer.alloc(JPEG_SEGMENT_HEADER_BYTES + payload.length);
  segment[0] = JPEG_MARKER_PREFIX;
  segment[1] = JPEG_APP1;
  segment.writeUInt16BE(payload.length + JPEG_MARKER_BYTES, JPEG_MARKER_BYTES);
  payload.copy(segment, JPEG_SEGMENT_HEADER_BYTES);
  return segment;
}

/**
 * Encodes an Ultra HDR JPEG conforming to ISO 21496-1 and CIPA DC-007 MPF.
 * Contains base SDR JPEG image and secondary embedded gain map JPEG.
 */
export async function encodeUltraHdrJpeg(
  sdrRgb: Buffer | Float32Array,
  hdrRgb: Float32Array,
  width: number,
  height: number,
  options?: { quality?: number; gainMapMax?: number }
): Promise<Buffer> {
  const quality = Math.max(1, Math.min(100, options?.quality || 90));
  const gainMapMax = options?.gainMapMax || 3.0; // Up to 8x luminance headroom

  // 1. Prepare SDR Buffer
  let sdrBuffer: Buffer;
  if (Buffer.isBuffer(sdrRgb)) {
    sdrBuffer = sdrRgb;
  } else {
    sdrBuffer = Buffer.alloc(width * height * 3);
    for (let i = 0; i < width * height * 3; i++) {
      sdrBuffer[i] = Math.max(0, Math.min(255, Math.round(sdrRgb[i] * 255.0)));
    }
  }

  // 2. Compute 8-bit log2 Gain Map between HDR radiance and SDR luminance
  const totalPixels = width * height;
  const gainMapBytes = Buffer.allocUnsafe(totalPixels);
  // The offset written to the XMP metadata, so a decoder applying the metadata inverts this exactly.
  const eps = ULTRA_HDR_DEFAULT_OFFSET;
  const srgbU8ToLinear = getSrgbU8ToLinear();

  for (let i = 0; i < totalPixels; i++) {
    const idx = i * 3;
    const rHdr = Math.max(0, hdrRgb[idx]);
    const gHdr = Math.max(0, hdrRgb[idx + 1]);
    const bHdr = Math.max(0, hdrRgb[idx + 2]);
    const yHdr = 0.2126 * rHdr + 0.7152 * gHdr + 0.0722 * bHdr;

    const rSdr = srgbU8ToLinear[sdrBuffer[idx]];
    const gSdr = srgbU8ToLinear[sdrBuffer[idx + 1]];
    const bSdr = srgbU8ToLinear[sdrBuffer[idx + 2]];
    const ySdr = 0.2126 * rSdr + 0.7152 * gSdr + 0.0722 * bSdr;

    const ratio = (yHdr + eps) / (ySdr + eps);
    const logGain = Math.log2(Math.max(1e-4, ratio));
    const normGain = Math.max(0.0, Math.min(1.0, logGain / gainMapMax));

    gainMapBytes[i] = Math.round(normGain * 255.0);
  }

  // 3. Encode Secondary Gain Map JPEG; its own XMP carries the ISO 21496-1 gain map parameters.
  const gainMapBase = await sharp(gainMapBytes, {
    raw: { width, height, channels: 1 },
  })
    .jpeg({ quality: Math.min(85, quality), mozjpeg: true })
    .toBuffer();
  const secondaryJpeg = Buffer.concat([
    gainMapBase.subarray(0, JPEG_MARKER_BYTES),
    buildXmpApp1Segment(buildIso21496GainMapXmp(gainMapMax)),
    gainMapBase.subarray(JPEG_MARKER_BYTES),
  ]);

  // 4. Encode Primary SDR JPEG
  const primaryJpeg = await sharp(sdrBuffer, {
    raw: { width, height, channels: 3 },
  })
    .jpeg({ quality, mozjpeg: true })
    .toBuffer();

  // 5. Construct the primary XMP Marker (APP1): Container directory and hdrgm:Version
  const app1 = buildXmpApp1Segment(buildIso21496Xmp(secondaryJpeg.length));

  // 6. Construct CIPA DC-007 Multi-Picture Format (MPF) Marker (APP2)
  // APP2 header 'MPF\0' + Little Endian TIFF header
  const mpfTiffOffset = 4;
  const mpfHeader = Buffer.from('MPF\0', 'ascii');
  const mpfTiff = Buffer.alloc(64);
  mpfTiff.write('II', 0); // Little endian
  mpfTiff.writeUInt16LE(42, 2);
  mpfTiff.writeUInt32LE(8, 4); // Offset to MP Index IFD

  let p = 8;
  mpfTiff.writeUInt16LE(3, p); // 3 tags
  p += 2;

  // Tag 0xB000: MPFVersion (4 bytes '0100')
  mpfTiff.writeUInt16LE(0xb000, p);
  mpfTiff.writeUInt16LE(7, p + 2); // UNDEFINED
  mpfTiff.writeUInt32LE(4, p + 4);
  mpfTiff.write('0100', p + 8, 'ascii');
  p += 12;

  // Tag 0xB001: NumberOfImages (2)
  mpfTiff.writeUInt16LE(0xb001, p);
  mpfTiff.writeUInt16LE(4, p + 2); // LONG
  mpfTiff.writeUInt32LE(1, p + 4);
  mpfTiff.writeUInt32LE(2, p + 8);
  p += 12;

  // Tag 0xB002: MPImageList offset
  const mpImageListOffset = p + 16;
  mpfTiff.writeUInt16LE(0xb002, p);
  mpfTiff.writeUInt16LE(7, p + 2); // UNDEFINED
  mpfTiff.writeUInt32LE(32, p + 4); // 2 entries of 16 bytes each
  mpfTiff.writeUInt32LE(mpImageListOffset, p + 8);
  p += 12;

  mpfTiff.writeUInt32LE(0, p); // Next IFD offset = 0
  p += 4;

  // MP Entry 1 & 2 exact sizes and offsets
  const app2Length = 4 + mpfHeader.length + p + 16 + 16;
  const primaryWithMarkersSize = primaryJpeg.length + app1.length + app2Length;

  // MP Entry 1 (Primary image)
  const mpEntry1 = Buffer.alloc(16);
  mpEntry1.writeUInt32LE(0x030000, 0); // Primary Image type
  mpEntry1.writeUInt32LE(primaryWithMarkersSize, 4);
  mpEntry1.writeUInt32LE(0, 8); // Offset 0

  // MP Entry 2 (Secondary Gain Map image)
  const mpEntry2 = Buffer.alloc(16);
  mpEntry2.writeUInt32LE(0x000000, 0);
  mpEntry2.writeUInt32LE(secondaryJpeg.length, 4);
  // Exact offset from MPF TIFF header (at 10 + app1.length) to secondary JPEG (at primaryWithMarkersSize)
  const offsetToSecondary = primaryWithMarkersSize - (10 + app1.length);
  mpEntry2.writeUInt32LE(offsetToSecondary, 8);

  const mpfPayload = Buffer.concat([mpfHeader, mpfTiff.subarray(0, p), mpEntry1, mpEntry2]);
  const app2 = Buffer.alloc(4 + mpfPayload.length);
  app2[0] = 0xff;
  app2[1] = 0xe2;
  app2.writeUInt16BE(mpfPayload.length + 2, 2);
  mpfPayload.copy(app2, 4);

  // 7. Assemble final Ultra HDR JPEG: SOI + APP1 + APP2 + primary JPEG (sans SOI) + secondary JPEG
  const soiHeaderBytes = 2;
  const primarySoi = primaryJpeg.subarray(0, soiHeaderBytes);
  const primaryBody = primaryJpeg.subarray(soiHeaderBytes);
  return Buffer.concat([
    primarySoi,
    app1,
    app2,
    primaryBody,
    secondaryJpeg,
  ]);
}

export interface UltraHdrGainMapParams {
  gainMapMin: number;
  gainMapMax: number;
  gamma: number;
  offsetSdr: number;
  offsetHdr: number;
}

/** A marker segment of a JPEG header; `start`..`end` bound its payload (the length field excluded). */
interface JpegHeaderSegment {
  marker: number;
  start: number;
  end: number;
}

/** Fails closed on a JPEG stream that is not a well-formed Ultra HDR container part. */
function invalidUltraHdr(detail: string): ConversionFailedError {
  return new ConversionFailedError(`Invalid Ultra HDR JPEG: ${detail}.`);
}

/** Position of the next marker prefix at or after `pos`, skipping fill bytes; throws when none follows. */
function findNextMarker(jpeg: Buffer, pos: number, what: string): number {
  let at = pos;
  while (at + 1 < jpeg.length && jpeg[at] === JPEG_MARKER_PREFIX && jpeg[at + 1] === JPEG_MARKER_PREFIX) at++;
  if (at + 1 >= jpeg.length || jpeg[at] !== JPEG_MARKER_PREFIX) {
    throw invalidUltraHdr(`${what} has a malformed marker at offset ${at}`);
  }
  return at;
}

/** Markers that stand alone, without a length field. */
function isStandaloneMarker(marker: number): boolean {
  return marker === JPEG_TEM || (marker >= JPEG_RST_FIRST && marker <= JPEG_RST_LAST);
}

/** Exclusive end of the length-prefixed marker segment starting at `pos`, validated against the buffer. */
function markerSegmentEnd(jpeg: Buffer, pos: number, what: string): number {
  if (pos + JPEG_SEGMENT_HEADER_BYTES > jpeg.length) throw invalidUltraHdr(`${what} is truncated inside a marker segment`);
  const length = jpeg.readUInt16BE(pos + JPEG_MARKER_BYTES);
  if (length < JPEG_MARKER_BYTES || pos + JPEG_MARKER_BYTES + length > jpeg.length) {
    throw invalidUltraHdr(`${what} has a marker segment at offset ${pos} that overruns the file`);
  }
  return pos + JPEG_MARKER_BYTES + length;
}

/**
 * Walks the marker segments of a JPEG header from SOI up to the first SOS (or EOI), validating each
 * length against the buffer. Entropy-coded data is never scanned, so bytes inside APPn payloads
 * (an EXIF thumbnail, say) cannot be mistaken for image boundaries.
 */
function readJpegHeaderSegments(jpeg: Buffer, what: string): JpegHeaderSegment[] {
  if (jpeg.length < JPEG_MIN_STREAM_BYTES || jpeg[0] !== JPEG_MARKER_PREFIX || jpeg[1] !== JPEG_SOI) {
    throw invalidUltraHdr(`${what} does not start with an SOI marker`);
  }
  const segments: JpegHeaderSegment[] = [];
  let pos = JPEG_MARKER_BYTES;
  for (;;) {
    pos = findNextMarker(jpeg, pos, what);
    const marker = jpeg[pos + 1];
    if (marker === JPEG_SOS || marker === JPEG_EOI) return segments;
    if (isStandaloneMarker(marker)) {
      pos += JPEG_MARKER_BYTES;
      continue;
    }
    const end = markerSegmentEnd(jpeg, pos, what);
    if (segments.length >= JPEG_MAX_HEADER_SEGMENTS) {
      throw invalidUltraHdr(`${what} has more than ${JPEG_MAX_HEADER_SEGMENTS} header segments`);
    }
    segments.push({ marker, start: pos + JPEG_SEGMENT_HEADER_BYTES, end });
    pos = end;
  }
}

/** Returns the XMP packet stored in the first APP1 XMP segment of a JPEG header, or '' when absent. */
function readJpegXmp(jpeg: Buffer, segments: readonly JpegHeaderSegment[]): string {
  for (const segment of segments) {
    const idEnd = segment.start + XMP_NAMESPACE_ID.length;
    if (segment.marker === JPEG_APP1 && idEnd <= segment.end && jpeg.subarray(segment.start, idEnd).equals(XMP_NAMESPACE_ID)) {
      return jpeg.subarray(idEnd, segment.end).toString('utf-8');
    }
  }
  return '';
}

/** Byte range of the gain map JPEG inside an Ultra HDR file. */
interface GainMapLocation {
  offset: number;
  /** Number of bytes in the gain map image; the legacy scan has none and runs to the end of the file. */
  length: number;
  /** Exclusive end of the primary image: the gain map offset unless other images sit between them. */
  primaryEnd: number;
}

// CIPA DC-007 Multi-Picture Format index (APP2 "MPF\0" followed by a TIFF structure).
const MPF_IDENTIFIER = Buffer.from('MPF\0', 'ascii');
const MPF_TIFF_HEADER_BYTES = 8;
const MPF_TIFF_MAGIC = 42;
const MPF_TIFF_BYTE_ORDER_BYTES = 2;
const MPF_TIFF_MAGIC_OFFSET = 2;
const MPF_TIFF_IFD_OFFSET_FIELD = 4;
const MPF_IFD_COUNT_BYTES = 2;
const MPF_IFD_ENTRY_BYTES = 12;
const MPF_TAG_NUMBER_OF_IMAGES = 0xb001;
const MPF_TAG_ENTRIES = 0xb002;
const MPF_MP_ENTRY_BYTES = 16;
const MPF_MP_ENTRY_SIZE_FIELD = 4;
const MPF_MP_ENTRY_OFFSET_FIELD = 8;
const MPF_IFD_ENTRY_COUNT_FIELD = 4;
const MPF_IFD_ENTRY_VALUE_FIELD = 8;
const MPF_MIN_IMAGES = 2;
const MPF_SECONDARY_INDEX = 1;
/** Upper bound on listed images; real files hold a handful (primary, gain map, depth, ...). */
const MPF_MAX_IMAGES = 64;

function invalidMpf(detail: string): ConversionFailedError {
  return invalidUltraHdr(`MPF ${detail}`);
}

/** A validated secondary image of the MPF index, with whether its own XMP declares gain map metadata. */
interface MpfCandidate extends GainMapLocation {
  carriesGainMap: boolean;
}

/** Bounds-checked field readers over the TIFF structure of an MPF index, in the byte order it declares. */
interface MpfFieldReader {
  length: number;
  u16: (at: number) => number;
  u32: (at: number) => number;
}

function createMpfFieldReader(tiff: Buffer): MpfFieldReader {
  if (tiff.length < MPF_TIFF_HEADER_BYTES) throw invalidMpf('index is truncated');
  const order = tiff.toString('latin1', 0, MPF_TIFF_BYTE_ORDER_BYTES);
  if (order !== 'II' && order !== 'MM') throw invalidMpf('byte order marker is neither II nor MM');
  const bigEndian = order === 'MM';
  const u16 = (at: number): number => {
    checkMpfField(tiff, at, UINT16_BYTES);
    return bigEndian ? tiff.readUInt16BE(at) : tiff.readUInt16LE(at);
  };
  const u32 = (at: number): number => {
    checkMpfField(tiff, at, UINT32_BYTES);
    return bigEndian ? tiff.readUInt32BE(at) : tiff.readUInt32LE(at);
  };
  return { length: tiff.length, u16, u32 };
}

function checkMpfField(tiff: Buffer, at: number, bytes: number): void {
  if (at < 0 || at + bytes > tiff.length) throw invalidMpf(`field at offset ${at} lies outside the index`);
}

/** The MP Entry table: where it starts and how many images it lists. */
interface MpfEntryTable {
  offset: number;
  imageCount: number;
}

/** The MPF tags of interest; -1 and null mark tags the IFD does not contain. */
interface MpfTags {
  declaredImages: number | null;
  entriesBytes: number;
  entriesOffset: number;
}

function readMpfTags(reader: MpfFieldReader, ifd: number, tagCount: number): MpfTags {
  const tags: MpfTags = { declaredImages: null, entriesBytes: -1, entriesOffset: -1 };
  for (let i = 0; i < tagCount; i++) {
    const at = ifd + MPF_IFD_COUNT_BYTES + i * MPF_IFD_ENTRY_BYTES;
    const tag = reader.u16(at);
    if (tag === MPF_TAG_NUMBER_OF_IMAGES) tags.declaredImages = reader.u32(at + MPF_IFD_ENTRY_VALUE_FIELD);
    if (tag === MPF_TAG_ENTRIES) {
      tags.entriesBytes = reader.u32(at + MPF_IFD_ENTRY_COUNT_FIELD);
      tags.entriesOffset = reader.u32(at + MPF_IFD_ENTRY_VALUE_FIELD);
    }
  }
  return tags;
}

/** Reads the index IFD and returns the validated MP Entry table. */
function readMpfEntryTable(reader: MpfFieldReader): MpfEntryTable {
  const { u16, u32 } = reader;
  if (u16(MPF_TIFF_MAGIC_OFFSET) !== MPF_TIFF_MAGIC) throw invalidMpf('TIFF magic number is not 42');
  const ifd = u32(MPF_TIFF_IFD_OFFSET_FIELD);
  if (ifd < MPF_TIFF_HEADER_BYTES) throw invalidMpf(`IFD offset ${ifd} is inside the TIFF header`);
  const tagCount = u16(ifd);
  if (ifd + MPF_IFD_COUNT_BYTES + tagCount * MPF_IFD_ENTRY_BYTES > reader.length) {
    throw invalidMpf(`IFD declares ${tagCount} entries that do not fit the index`);
  }
  const { declaredImages, entriesBytes, entriesOffset } = readMpfTags(reader, ifd, tagCount);
  if (entriesOffset < 0) throw invalidMpf('index has no MP Entry table');
  if (entriesBytes % MPF_MP_ENTRY_BYTES !== 0 || entriesBytes < MPF_MIN_IMAGES * MPF_MP_ENTRY_BYTES) {
    throw invalidMpf(`MP Entry table length ${entriesBytes} is not a whole number of at least ${MPF_MIN_IMAGES} entries`);
  }
  if (entriesOffset < MPF_TIFF_HEADER_BYTES || entriesOffset + entriesBytes > reader.length) {
    throw invalidMpf('MP Entry table lies outside the index');
  }
  const imageCount = entriesBytes / MPF_MP_ENTRY_BYTES;
  if (declaredImages !== null && declaredImages !== imageCount) {
    throw invalidMpf(`NumberOfImages ${declaredImages} does not match the ${imageCount} MP Entries`);
  }
  if (imageCount > MPF_MAX_IMAGES) throw invalidMpf(`index lists ${imageCount} images, more than the supported ${MPF_MAX_IMAGES}`);
  return { offset: entriesOffset, imageCount };
}

/**
 * Validates one secondary image against the file: size, bounds, no overlap with the data before it,
 * SOI, and a well-formed header (whether or not it ends up selected).
 */
function validateMpfSecondary(buf: Buffer, index: number, offset: number, size: number, previousEnd: number): boolean {
  if (size < JPEG_MIN_STREAM_BYTES) throw invalidMpf(`image ${index} size ${size} is too small for a JPEG`);
  if (offset + size > buf.length) {
    throw invalidMpf(`image ${index} offset ${offset} with size ${size} lies outside the ${buf.length}-byte file`);
  }
  // Images are stored one after another; a range that starts before the previous one ended would
  // make the same bytes count as two images and lets a table multiply the work done per byte.
  if (offset < previousEnd) {
    throw invalidMpf(`image ${index} offset ${offset} overlaps the preceding data that ends at ${previousEnd}`);
  }
  if (buf[offset] !== JPEG_MARKER_PREFIX || buf[offset + 1] !== JPEG_SOI) {
    throw invalidMpf(`image ${index} offset ${offset} does not start with an SOI marker`);
  }
  const image = buf.subarray(offset, offset + size);
  return carriesGainMapXmp(readJpegXmp(image, readJpegHeaderSegments(image, `MPF image ${index}`)));
}

/**
 * Every secondary entry with a non-zero offset is a candidate (index 1 in two-image files); each one
 * is validated, and they must be stored in increasing, non-overlapping order after the MPF segment.
 */
function readMpfCandidates(
  buf: Buffer,
  reader: MpfFieldReader,
  table: MpfEntryTable,
  tiffStart: number,
  mpfSegmentEnd: number
): MpfCandidate[] {
  const candidates: MpfCandidate[] = [];
  let previousEnd = mpfSegmentEnd;
  for (let i = MPF_SECONDARY_INDEX; i < table.imageCount; i++) {
    const entryAt = table.offset + i * MPF_MP_ENTRY_BYTES;
    const relativeOffset = reader.u32(entryAt + MPF_MP_ENTRY_OFFSET_FIELD);
    if (relativeOffset === 0) continue;
    const size = reader.u32(entryAt + MPF_MP_ENTRY_SIZE_FIELD);
    const offset = tiffStart + relativeOffset;
    const carriesGainMap = validateMpfSecondary(buf, i, offset, size, previousEnd);
    candidates.push({ offset, length: size, primaryEnd: 0, carriesGainMap });
    previousEnd = offset + size;
  }
  return candidates;
}

/** The first APP2 segment of the primary image that holds an MPF index, or undefined. */
function findMpfSegment(buf: Buffer, segments: readonly JpegHeaderSegment[]): JpegHeaderSegment | undefined {
  return segments.find((s) => {
    const idEnd = s.start + MPF_IDENTIFIER.length;
    return s.marker === JPEG_APP2 && idEnd <= s.end && buf.subarray(s.start, idEnd).equals(MPF_IDENTIFIER);
  });
}

/** True when the primary JPEG terminates with an EOI marker directly ahead of `firstOffset`. */
function hasPrimaryEoiBefore(buf: Buffer, segmentEnd: number, firstOffset: number): boolean {
  return (
    firstOffset >= segmentEnd + JPEG_MARKER_BYTES &&
    buf[firstOffset - JPEG_MARKER_BYTES] === JPEG_MARKER_PREFIX &&
    buf[firstOffset - 1] === JPEG_EOI
  );
}

/**
 * Resolves the gain map from the MPF index of the primary image. Returns null when the primary has
 * no MPF segment; any index that is present but inconsistent with the file throws.
 *
 * The primary JPEG always runs up to the first secondary offset (`firstOffset`): Pixel cameras can
 * record `img[0].size` shorter than the primary EOI, and Apple cameras can record legacy primary
 * bookkeeping slightly larger than `firstOffset` while still bounded by `buf.length` with an EOI
 * directly ahead of `firstOffset` (google/libultrahdr `jpegr.cpp:2008-2011`).
 */
function locateGainMapFromMpf(buf: Buffer, segments: readonly JpegHeaderSegment[]): GainMapLocation | null {
  const segment = findMpfSegment(buf, segments);
  if (!segment) return null;
  const tiffStart = segment.start + MPF_IDENTIFIER.length;
  const reader = createMpfFieldReader(buf.subarray(tiffStart, segment.end));
  const table = readMpfEntryTable(reader);
  const primarySize = reader.u32(table.offset + MPF_MP_ENTRY_SIZE_FIELD);
  if (reader.u32(table.offset + MPF_MP_ENTRY_OFFSET_FIELD) !== 0) throw invalidMpf('primary image entry has a non-zero offset');

  const candidates = readMpfCandidates(buf, reader, table, tiffStart, segment.end);
  if (candidates.length === 0) throw invalidMpf('index lists no secondary image with a non-zero offset');
  const firstOffset = candidates[0].offset;
  const primaryExceedsOffset = primarySize > firstOffset;
  const appleBookkeepingValid = primarySize <= buf.length && hasPrimaryEoiBefore(buf, segment.end, firstOffset);
  if (primarySize < segment.end || (primaryExceedsOffset && !appleBookkeepingValid)) {
    throw invalidMpf(`primary image size ${primarySize} is inconsistent with the first secondary offset ${firstOffset}`);
  }
  // The gain map is the secondary whose own XMP carries the gain map metadata. A file with a single
  // secondary may omit it; with several, guessing could hand an unrelated image to the decoder.
  const selected = candidates.find((candidate) => candidate.carriesGainMap) ?? (table.imageCount === MPF_MIN_IMAGES ? candidates[0] : undefined);
  if (selected) return { offset: selected.offset, length: selected.length, primaryEnd: firstOffset };
  throw invalidMpf(`index lists ${table.imageCount} images but no secondary image carries gain map metadata`);
}

/** Namespaces of the container item properties (`Item:Semantic`, `Item:Length`), without their URI scheme. */
const CONTAINER_ITEM_NAMESPACES: ReadonlySet<string> = new Set(['ns.google.com/photos/1.0/container/item/']);
const DEFAULT_CONTAINER_ITEM_PREFIX = 'Item';
const GAIN_MAP_ITEM_SEMANTIC = 'GainMap';
const CONTAINER_LIST_ITEM = /<(?:[\w.-]+:)?li\b[\s\S]*?<\/(?:[\w.-]+:)?li>/g;
const NON_NEGATIVE_INTEGER = /^\d+$/;
const XMLNS_BINDING = /xmlns:([A-Za-z_][\w.-]*)\s*=\s*(["'])(.*?)\2/g;

/** Prefixes bound to any namespace URI in `namespaces`, plus `defaultPrefix`. */
function xmpNamespacePrefixes(xmp: string, namespaces: ReadonlySet<string>, defaultPrefix: string): string[] {
  const prefixes = new Set([defaultPrefix]);
  for (const match of xmp.matchAll(XMLNS_BINDING)) {
    if (namespaces.has(match[3].replace(URI_SCHEME, ''))) prefixes.add(match[1]);
  }
  return [...prefixes];
}

/**
 * Resolves the gain map from the XMP container directory of the primary image: the GainMap item's
 * Item:Length counted back from the end of the file. Returns null when the directory lists no GainMap item.
 */
function locateGainMapFromXmpDirectory(buf: Buffer, primaryXmp: string): GainMapLocation | null {
  const prefixes = xmpNamespacePrefixes(primaryXmp, CONTAINER_ITEM_NAMESPACES, DEFAULT_CONTAINER_ITEM_PREFIX);
  for (const [chunk] of primaryXmp.matchAll(CONTAINER_LIST_ITEM)) {
    if (readPrefixedXmpProperty(chunk, prefixes, 'Semantic') !== GAIN_MAP_ITEM_SEMANTIC) continue;
    const rawLength = readPrefixedXmpProperty(chunk, prefixes, 'Length');
    if (rawLength === null || !NON_NEGATIVE_INTEGER.test(rawLength)) {
      throw invalidUltraHdr('the XMP container directory lists a GainMap item without a valid Item:Length');
    }
    const length = Number(rawLength);
    const offset = buf.length - length;
    if (length < JPEG_MIN_STREAM_BYTES || offset < JPEG_MIN_STREAM_BYTES) {
      throw invalidUltraHdr(`the XMP container directory declares a GainMap of ${length} bytes in a ${buf.length}-byte file`);
    }
    if (buf[offset] !== JPEG_MARKER_PREFIX || buf[offset + 1] !== JPEG_SOI) {
      throw invalidUltraHdr(`the GainMap item of the XMP container directory (offset ${offset}) does not start with an SOI marker`);
    }
    return { offset, length, primaryEnd: offset };
  }
  return null;
}

/** Last resort for files without an index: the first EOI directly followed by an SOI ends the primary image. */
function locateGainMapByScan(buf: Buffer): GainMapLocation {
  for (let i = JPEG_MARKER_BYTES; i < buf.length - JPEG_MARKER_BYTES; i++) {
    if (buf[i] === JPEG_MARKER_PREFIX && buf[i + 1] === JPEG_EOI && buf[i + 2] === JPEG_MARKER_PREFIX && buf[i + 3] === JPEG_SOI) {
      const offset = i + JPEG_MARKER_BYTES;
      return { offset, length: buf.length - offset, primaryEnd: offset };
    }
  }
  throw invalidUltraHdr('secondary gain map JPEG not detected');
}

/**
 * Namespaces of gain map metadata, without their URI scheme: the ISO 21496-1 one this engine writes,
 * the earlier Adobe one, and Apple's HDRGainMap namespace. XMP namespace names are identifiers, never fetched.
 */
const APPLE_GAIN_MAP_NAMESPACE = 'ns.apple.com/HDRGainMap/1.0/';
const APPLE_GAIN_MAP_NAMESPACES: ReadonlySet<string> = new Set([APPLE_GAIN_MAP_NAMESPACE]);
const APPLE_GAIN_MAP_AUX_TYPE = 'urn:com:apple:photo:2020:aux:hdrgainmap';
const DEFAULT_APPLE_GAIN_MAP_PREFIX = 'HDRGainMap';
const GAIN_MAP_NAMESPACES: ReadonlySet<string> = new Set([ISO_21496_NAMESPACE_NAME, 'ns.adobe.com/hdr-gain-map/1.0/']);
const URI_SCHEME = /^[a-z]+:\/\//i;
const DEFAULT_GAIN_MAP_PREFIX = 'hdrgm';
/** A plain decimal or exponent number, nothing before or after it. */
const XMP_NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
/** Plausible ranges: gains of at most 2^32 either way, a gamma within 1/16..16, offsets within one SDR unit. */
const GAIN_MAP_MAX_ABS_LOG2 = 32;
const GAIN_MAP_MAX_GAMMA = 16;
const GAIN_MAP_MIN_GAMMA = 1 / GAIN_MAP_MAX_GAMMA;
const GAIN_MAP_MAX_OFFSET = 1;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** True when an image's XMP binds a gain map namespace or declares a gain map `Version`. */
function carriesGainMapXmp(xmp: string): boolean {
  for (const match of xmp.matchAll(XMLNS_BINDING)) {
    const uri = match[3].replace(URI_SCHEME, '');
    if (GAIN_MAP_NAMESPACES.has(uri) || uri === APPLE_GAIN_MAP_NAMESPACE) return true;
  }
  return xmp.includes(APPLE_GAIN_MAP_AUX_TYPE) || readGainMapProperty(xmp, 'Version') !== null;
}

/** Raw text of an XMP property under any of `prefixes`, written as an attribute or a simple element. */
function readPrefixedXmpProperty(xmp: string, prefixes: readonly string[], name: string, rejectNested = false): string | null {
  for (const prefix of prefixes) {
    const qualified = escapeRegExp(`${prefix}:${name}`);
    const attribute = new RegExp(String.raw`(?<![\w.:-])${qualified}\s*=\s*(["'])(.*?)\1`).exec(xmp);
    if (attribute) return attribute[2].trim();
    const element = new RegExp(`<${qualified}>([\\s\\S]*?)</${qualified}>`).exec(xmp);
    if (element) {
      if (rejectNested && element[1].includes('<')) {
        throw new ConversionFailedError(`Unsupported Ultra HDR JPEG: per-channel ${prefix}:${name} values are not supported.`);
      }
      return element[1].trim();
    }
  }
  return null;
}

/** Raw text of a gain map property, written as an attribute (either quote) or a simple element. */
function readGainMapProperty(xmp: string, name: string): string | null {
  return readPrefixedXmpProperty(xmp, xmpNamespacePrefixes(xmp, GAIN_MAP_NAMESPACES, DEFAULT_GAIN_MAP_PREFIX), name, true);
}

/** Linear Apple `HDRGainMapHeadroom` converted to log2 GainMapMax, or null when absent. */
function readAppleGainMapMax(xmp: string): number | null {
  const raw = readPrefixedXmpProperty(xmp, xmpNamespacePrefixes(xmp, APPLE_GAIN_MAP_NAMESPACES, DEFAULT_APPLE_GAIN_MAP_PREFIX), 'HDRGainMapHeadroom', true);
  if (raw === null) return null;
  const headroom = Number(raw);
  if (!XMP_NUMBER.test(raw) || !Number.isFinite(headroom) || headroom <= 0) {
    throw new ConversionFailedError(`Invalid Ultra HDR JPEG: HDRGainMapHeadroom "${raw}" is not a positive finite number.`);
  }
  return Math.log2(headroom);
}

function readGainMapNumber(xmp: string, name: string): number | null {
  const raw = readGainMapProperty(xmp, name);
  if (raw === null) return null;
  const value = Number(raw);
  if (!XMP_NUMBER.test(raw) || !Number.isFinite(value)) {
    throw new ConversionFailedError(`Invalid Ultra HDR JPEG: ${name} "${raw}" is not a finite number.`);
  }
  return value;
}

function requireRange(name: string, value: number, min: number, max: number): void {
  if (value < min || value > max) {
    throw new ConversionFailedError(`Invalid Ultra HDR JPEG: ${name} ${value} is outside ${min}..${max}.`);
  }
}

/**
 * Resolves the gain map parameters. The gain map image's own XMP is authoritative (that is where
 * the Ultra HDR layout stores them); the primary XMP is consulted for packets that repeat them.
 * Values that are present but malformed or implausible are rejected rather than replaced by defaults.
 */
function resolveGainMapParams(gainMapXmp: string, primaryXmp: string): UltraHdrGainMapParams {
  const read = (name: string, fallback: number): number =>
    readGainMapNumber(gainMapXmp, name) ?? readGainMapNumber(primaryXmp, name) ?? fallback;
  const baseIsHdr = readGainMapProperty(gainMapXmp, 'BaseRenditionIsHDR') ?? readGainMapProperty(primaryXmp, 'BaseRenditionIsHDR');
  if (baseIsHdr !== null && baseIsHdr.toLowerCase() === 'true') {
    throw new ConversionFailedError('Unsupported Ultra HDR JPEG: BaseRenditionIsHDR="True" (an HDR base rendition) is not supported.');
  }
  const appleMax = readAppleGainMapMax(gainMapXmp) ?? readAppleGainMapMax(primaryXmp);
  const isAppleGainMap =
    appleMax !== null ||
    gainMapXmp.includes(APPLE_GAIN_MAP_NAMESPACE) ||
    gainMapXmp.includes(APPLE_GAIN_MAP_AUX_TYPE);
  const defaultOffset = isAppleGainMap ? 0 : ULTRA_HDR_DEFAULT_OFFSET;
  const params: UltraHdrGainMapParams = {
    gainMapMin: read('GainMapMin', 0),
    gainMapMax: read('GainMapMax', appleMax ?? ULTRA_HDR_DEFAULT_GAIN_MAP_MAX),
    gamma: read('Gamma', 1),
    offsetSdr: read('OffsetSDR', defaultOffset),
    offsetHdr: read('OffsetHDR', defaultOffset),
  };
  requireRange('GainMapMin', params.gainMapMin, -GAIN_MAP_MAX_ABS_LOG2, GAIN_MAP_MAX_ABS_LOG2);
  requireRange('GainMapMax', params.gainMapMax, -GAIN_MAP_MAX_ABS_LOG2, GAIN_MAP_MAX_ABS_LOG2);
  if (params.gainMapMin > params.gainMapMax) {
    throw new ConversionFailedError(
      `Invalid Ultra HDR JPEG: GainMapMin ${params.gainMapMin} is above GainMapMax ${params.gainMapMax}.`
    );
  }
  if (params.gamma <= 0) {
    throw new ConversionFailedError('Invalid Ultra HDR JPEG: Gamma must be positive.');
  }
  requireRange('Gamma', params.gamma, GAIN_MAP_MIN_GAMMA, GAIN_MAP_MAX_GAMMA);
  requireRange('OffsetSDR', params.offsetSdr, 0, GAIN_MAP_MAX_OFFSET);
  requireRange('OffsetHDR', params.offsetHdr, 0, GAIN_MAP_MAX_OFFSET);
  return params;
}

/**
 * Extracts and decodes ISO 21496-1 gain map and SDR base image from an Ultra HDR JPEG.
 *
 * The gain map is located, in order of authority, by the MPF index of the primary image, by the GainMap
 * item of the XMP container directory, and last by scanning for an EOI directly followed by an SOI.
 * An index that is present but inconsistent with the file throws instead of falling back.
 */
export function decodeUltraHdrJpeg(buf: Buffer): {
  primaryJpeg: Buffer;
  secondaryJpeg: Buffer;
  xmp: string;
  gainMapMax: number;
  gainMapParams: UltraHdrGainMapParams;
} {
  const headerSegments = readJpegHeaderSegments(buf, 'primary image');
  const xmp = readJpegXmp(buf, headerSegments);
  const location =
    locateGainMapFromMpf(buf, headerSegments) ?? locateGainMapFromXmpDirectory(buf, xmp) ?? locateGainMapByScan(buf);

  const primaryJpeg = buf.subarray(0, location.primaryEnd);
  const secondaryJpeg = buf.subarray(location.offset, location.offset + location.length);
  const gainMapXmp = readJpegXmp(secondaryJpeg, readJpegHeaderSegments(secondaryJpeg, 'gain map image'));
  const gainMapParams = resolveGainMapParams(gainMapXmp, xmp);

  return { primaryJpeg, secondaryJpeg, xmp, gainMapMax: gainMapParams.gainMapMax, gainMapParams };
}

/**
 * Decodes and reconstructs the full HDR Float32Array linear radiance from an Ultra HDR JPEG
 * using the primary SDR image, secondary Gain Map JPEG, and ISO 21496-1 metadata.
 */
export async function reconstructUltraHdr(buf: Buffer): Promise<{
  rgbFloat: Float32Array;
  sdrRgb: Buffer;
  width: number;
  height: number;
  gainMapMax: number;
}> {
  const { primaryJpeg, secondaryJpeg, gainMapParams } = decodeUltraHdrJpeg(buf);
  const { gainMapMin, gainMapMax, gamma, offsetSdr, offsetHdr } = gainMapParams;

  // Decode primary SDR JPEG
  await assertEncodedImageWithinLimit(primaryJpeg, HDR_FLOAT_PIXEL_BUDGET);
  const { data: sdrData, info: sdrInfo } = await openLimitedSharp(primaryJpeg)
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const width = sdrInfo.width;
  const height = sdrInfo.height;

  // Decode secondary Gain Map JPEG (grayscale, resized if needed to match primary dimension)
  await assertEncodedImageWithinLimit(secondaryJpeg);
  const gmBuffer = await openLimitedSharp(secondaryJpeg)
    .resize(width, height, { fit: 'fill' })
    .toColourspace('b-w')
    .raw()
    .toBuffer();

  const totalPixels = width * height;
  const rgbFloat = new Float32Array(totalPixels * 3);
  const srgbU8ToLinear = getSrgbU8ToLinear();
  const gainRatioLut = new Float32Array(256);
  const invGamma = 1.0 / gamma;
  const gainRange = gainMapMax - gainMapMin;
  for (let g = 0; g < 256; g++) {
    const logGain = gainMapMin + Math.pow(g / 255.0, invGamma) * gainRange;
    gainRatioLut[g] = Math.pow(2.0, logGain);
  }

  for (let i = 0; i < totalPixels; i++) {
    const ratio = gainRatioLut[gmBuffer[i] ?? 0];
    const idx = i * 3;
    const rLinSdr = srgbU8ToLinear[sdrData[idx]];
    const gLinSdr = srgbU8ToLinear[sdrData[idx + 1]];
    const bLinSdr = srgbU8ToLinear[sdrData[idx + 2]];

    rgbFloat[idx] = (rLinSdr + offsetSdr) * ratio - offsetHdr;
    rgbFloat[idx + 1] = (gLinSdr + offsetSdr) * ratio - offsetHdr;
    rgbFloat[idx + 2] = (bLinSdr + offsetSdr) * ratio - offsetHdr;
  }

  return { rgbFloat, sdrRgb: sdrData, width, height, gainMapMax };
}

// ============================================================================
// 16-bit TIFF & PNG Encoders with Embedded ICC Color Profiles
// ============================================================================

/**
 * Minimal ICC profile generator for Display P3, Rec.2020, and sRGB.
 */
export function createMinimalRgbIcc(
  name: string,
  primaries: { r: [number, number, number]; g: [number, number, number]; b: [number, number, number] },
  gamma: number = 2.2
): Buffer {
  const toS15Fixed16 = (val: number) => Math.round(val * 65536);
  const makeXyzTag = (x: number, y: number, z: number) => {
    const t = Buffer.alloc(20);
    t.write('XYZ ', 0);
    t.writeInt32BE(toS15Fixed16(x), 8);
    t.writeInt32BE(toS15Fixed16(y), 12);
    t.writeInt32BE(toS15Fixed16(z), 16);
    return t;
  };
  const descTag = Buffer.alloc(12 + name.length + 12);
  descTag.write('desc', 0);
  descTag.writeUInt32BE(name.length + 1, 8);
  descTag.write(name, 12, 'ascii');
  const curvTag = Buffer.alloc(14);
  curvTag.write('curv', 0);
  curvTag.writeUInt32BE(1, 8);
  curvTag.writeUInt16BE(Math.round(gamma * 256), 12);
  const cprtTag = Buffer.alloc(28);
  cprtTag.write('text', 0);
  cprtTag.write('FileFairy ICC', 8, 'ascii');

  const tags: Array<{ sig: string; buf: Buffer }> = [
    { sig: 'desc', buf: descTag },
    { sig: 'cprt', buf: cprtTag },
    { sig: 'wtpt', buf: makeXyzTag(0.9642, 1.0, 0.8249) },
    { sig: 'rXYZ', buf: makeXyzTag(...primaries.r) },
    { sig: 'gXYZ', buf: makeXyzTag(...primaries.g) },
    { sig: 'bXYZ', buf: makeXyzTag(...primaries.b) },
    { sig: 'rTRC', buf: curvTag },
    { sig: 'gTRC', buf: curvTag },
    { sig: 'bTRC', buf: curvTag },
  ];

  let currentOffset = 128 + 4 + tags.length * 12;
  const tagEntries = tags.map((t) => {
    const entry = { sig: t.sig, offset: currentOffset, length: t.buf.length };
    currentOffset += (t.buf.length + 3) & ~3;
    return entry;
  });

  const profile = Buffer.alloc(currentOffset);
  profile.writeUInt32BE(currentOffset, 0);
  profile.write('lcms', 4);
  profile.writeUInt32BE(0x02100000, 8);
  profile.write('mntr', 12);
  profile.write('RGB ', 16);
  profile.write('XYZ ', 20);
  profile.writeUInt16BE(2026, 24);
  profile.writeUInt16BE(1, 26);
  profile.writeUInt16BE(1, 28);
  profile.write('acsp', 36);
  profile.write('APPL', 40);
  profile.writeInt32BE(toS15Fixed16(0.9642), 68);
  profile.writeInt32BE(toS15Fixed16(1.0), 72);
  profile.writeInt32BE(toS15Fixed16(0.8249), 76);

  profile.writeUInt32BE(tags.length, 128);
  tagEntries.forEach((e, i) => {
    const tablePos = 132 + i * 12;
    profile.write(e.sig, tablePos, 'ascii');
    profile.writeUInt32BE(e.offset, tablePos + 4);
    profile.writeUInt32BE(e.length, tablePos + 8);
    tags[i].buf.copy(profile, e.offset);
  });
  return profile;
}

export const DISPLAY_P3_ICC = createMinimalRgbIcc('Display P3', { r: [0.5151, 0.2412, -0.0011], g: [0.2919, 0.6922, 0.045], b: [0.1571, 0.0666, 0.781] });
export const REC2020_ICC = createMinimalRgbIcc('Rec.2020', { r: [0.637, 0.2627, 0.0], g: [0.1446, 0.678, 0.0281], b: [0.1689, 0.0593, 0.7968] });

/**
 * Encodes 16-bit RGB Uint16Array samples into an authentic Tagged Image File Format (TIFF) container.
 */
export function encode16BitTiff(width: number, height: number, rgb16: Uint16Array, iccProfile?: Buffer): Buffer {
  const hasIcc = Boolean(iccProfile && iccProfile.length > 0);
  const ifdCount = hasIcc ? 13 : 12;
  const ifdOffset = 8;
  const extraOffset = ifdOffset + 2 + ifdCount * 12 + 4;
  const pixelDataOffset = extraOffset + 22 + (hasIcc ? iccProfile!.length : 0);
  const pixelDataSize = width * height * 3 * 2;
  const buf = Buffer.alloc(pixelDataOffset + pixelDataSize);
  buf.write('II', 0);
  buf.writeUInt16LE(42, 2);
  buf.writeUInt32LE(ifdOffset, 4);

  const [bpsOffset, xresOffset, yresOffset, iccOffset] = [extraOffset, extraOffset + 6, extraOffset + 14, extraOffset + 22];
  buf.writeUInt16LE(16, bpsOffset);
  buf.writeUInt16LE(16, bpsOffset + 2);
  buf.writeUInt16LE(16, bpsOffset + 4);
  buf.writeUInt32LE(72, xresOffset);
  buf.writeUInt32LE(1, xresOffset + 4);
  buf.writeUInt32LE(72, yresOffset);
  buf.writeUInt32LE(1, yresOffset + 4);
  if (hasIcc) iccProfile!.copy(buf, iccOffset);

  const ifdEntries: Array<[number, number, number, number]> = [
    [256, 4, 1, width], [257, 4, 1, height], [258, 3, 3, bpsOffset], [259, 3, 1, 1],
    [262, 3, 1, 2], [273, 4, 1, pixelDataOffset], [277, 3, 1, 3], [278, 4, 1, height],
    [279, 4, 1, pixelDataSize], [282, 5, 1, xresOffset], [283, 5, 1, yresOffset], [296, 3, 1, 2],
  ];
  if (hasIcc) ifdEntries.push([34675, 7, iccProfile!.length, iccOffset]);

  let pos = ifdOffset;
  buf.writeUInt16LE(ifdCount, pos);
  pos += 2;
  for (const [tag, type, count, val] of ifdEntries) {
    buf.writeUInt16LE(tag, pos);
    buf.writeUInt16LE(type, pos + 2);
    buf.writeUInt32LE(count, pos + 4);
    buf.writeUInt32LE(val, pos + 8);
    pos += 12;
  }
  buf.writeUInt32LE(0, pos);
  Buffer.from(rgb16.buffer, rgb16.byteOffset, rgb16.byteLength).copy(buf, pixelDataOffset);
  return buf;
}

export { encode16BitPng } from './png16';
