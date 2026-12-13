import zlib from 'node:zlib';
import {
  ConversionOptions,
  InvalidRawSensorError,
  UnsupportedRawCompressionError,
} from '../types';
import { decodeLosslessJpegStrip, readIfdNumberArray, readIfdRationalArray } from './image-lossless-jpeg';
import { RAW_SENSOR_PIXEL_BUDGET, assertInputPixels, assertPixelBudget } from './image-input-limits';
import { demosaicAhdBayerCfa, demosaicAmazeBayerCfa } from './raw-demosaic';
import {
  demosaicRcdBayerCfa,
  processFloat32LinearPipeline,
  unpackRawSensorBits,
} from './raw-hdr';

export type BayerPattern = 'RGGB' | 'BGGR' | 'GRBG' | 'GBRG';

export type Matrix3x3 = [number, number, number, number, number, number, number, number, number];

export interface BayerSensorData {
  width: number;
  height: number;
  pattern: BayerPattern;
  data: Uint8Array | Uint16Array | Float32Array;
  bitsPerSample?: number;
  whiteBalance?: [number, number, number]; // [rScale, gScale, bScale]
  asShotNeutral?: [number, number, number];
  blackLevel?: number | number[];
  whiteLevel?: number;
  colorMatrix?: Matrix3x3;
  colorMatrix1?: Matrix3x3; // Standard Illuminant A (Tungsten, 2856K)
  colorMatrix2?: Matrix3x3; // Standard Illuminant D65 (Daylight, 6504K)
  forwardMatrix1?: Matrix3x3; // Camera neutral to XYZ D50 under Illuminant A
  forwardMatrix2?: Matrix3x3; // Camera neutral to XYZ D50 under Illuminant D65
  activeArea?: [number, number, number, number]; // [top, left, bottom, right]
  defaultCropOrigin?: [number, number]; // [x, y]
  defaultCropSize?: [number, number]; // [width, height]
  cctKelvin?: number; // Scene correlated color temperature in Kelvin
  tint?: number;
  applySrgbGamma?: boolean;
  falseColorSuppression?: boolean | number;
  demosaicMethod?: 'amaze' | 'rcd' | 'ahd';
  highlightReconstruction?: boolean | 'clip' | 'blend' | 'reconstruct';
  targetColorSpace?: 'sRGB' | 'display-p3' | 'rec2020' | 'linear';
  outputDepth?: 8 | 16 | 32;
  gainMap?: boolean;
}

/** Standard Illuminant A Correlated Color Temperature (Tungsten, 2856K) */
export const STANDARD_ILLUMINANT_A_CCT = 2856;

/** Standard Illuminant D65 Correlated Color Temperature (Daylight, 6504K) */
export const STANDARD_ILLUMINANT_D65_CCT = 6504;

/** Standard Illuminant A (Tungsten, 2856K) Camera Calibration Matrix (3x3 row-major). */
export const STANDARD_ILLUMINANT_A_COLOR_MATRIX: Matrix3x3 = [
  1.2500, -0.3200, 0.0700,
  -0.1800, 1.2200, -0.0400,
  0.0400, -0.5800, 1.5400,
];

/** Standard D65 Camera Matrix (3x3 row-major) mapping raw sensor RGB to sRGB under standard D65 daylight. */
export const DEFAULT_D65_COLOR_MATRIX: Matrix3x3 = [
  1.6508, -0.6277, -0.0231,
  -0.2285, 1.3482, -0.1197,
  -0.0152, -0.4287, 1.4439,
];

/** Standard Bradford-adapted CIE XYZ D50 to sRGB (D65) transformation matrix (Adobe DNG 1.7.1.0). */
export const XYZ_D50_TO_SRGB_MATRIX: Matrix3x3 = [
  3.1338561, -1.6168667, -0.4906146,
  -0.9787684, 1.9161415, 0.0334540,
  0.0719453, -0.2289914, 1.4052427,
];

/** Multiplies two 3x3 matrices in row-major order: C = A * B. */
export function multiply3x3(a: readonly number[], b: readonly number[]): Matrix3x3 {
  const res = new Array<number>(9);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      res[r * 3 + c] =
        a[r * 3 + 0] * b[0 * 3 + c] +
        a[r * 3 + 1] * b[1 * 3 + c] +
        a[r * 3 + 2] * b[2 * 3 + c];
    }
  }
  return res as Matrix3x3;
}

/** Computes exact 3x3 matrix inverse using Gauss-Jordan elimination with partial row pivoting. */
export function invert3x3(matrix: readonly number[]): Matrix3x3 | null {
  if (!matrix || matrix.length !== 9 || matrix.some((v) => !Number.isFinite(v))) return null;
  const a: number[][] = [
    [matrix[0], matrix[1], matrix[2], 1, 0, 0],
    [matrix[3], matrix[4], matrix[5], 0, 1, 0],
    [matrix[6], matrix[7], matrix[8], 0, 0, 1],
  ];

  for (let i = 0; i < 3; i++) {
    let maxRow = i;
    let maxVal = Math.abs(a[i][i]);
    for (let r = i + 1; r < 3; r++) {
      const val = Math.abs(a[r][i]);
      if (val > maxVal) {
        maxVal = val;
        maxRow = r;
      }
    }
    if (maxVal < 1e-12 || !Number.isFinite(maxVal)) return null;
    if (maxRow !== i) {
      const tmp = a[i];
      a[i] = a[maxRow];
      a[maxRow] = tmp;
    }

    const pivot = a[i][i];
    for (let c = 0; c < 6; c++) a[i][c] /= pivot;
    for (let r = 0; r < 3; r++) {
      if (r === i) continue;
      const factor = a[r][i];
      for (let c = 0; c < 6; c++) a[r][c] -= factor * a[i][c];
    }
  }

  return [
    a[0][3], a[0][4], a[0][5],
    a[1][3], a[1][4], a[1][5],
    a[2][3], a[2][4], a[2][5],
  ];
}

/**
 * Validates Bayer sensor calibration parameters (whiteLevel, blackLevel) fail-closed.
 * Guarantees whiteLevel > maxBLevel and valid non-negative finite calibrations.
 */
export function validateBayerSensorCalibration(
  sensor: BayerSensorData,
  defaultWhiteLevel: number
): {
  defaultBLevel: number;
  maxBLevel: number;
  wLevel: number;
  hasArrayBlackLevel: boolean;
  blackLevelArr?: number[];
} {
  if (sensor.whiteLevel !== undefined) {
    if (!Number.isFinite(sensor.whiteLevel) || sensor.whiteLevel <= 0) {
      throw new Error(`Invalid Bayer calibration: whiteLevel (${sensor.whiteLevel}) must be a positive finite number.`);
    }
  }

  if (typeof sensor.blackLevel === 'number') {
    if (!Number.isFinite(sensor.blackLevel) || sensor.blackLevel < 0) {
      throw new Error(`Invalid Bayer calibration: blackLevel (${sensor.blackLevel}) must be a non-negative finite number.`);
    }
  } else if (Array.isArray(sensor.blackLevel)) {
    if (sensor.blackLevel.length !== 1 && sensor.blackLevel.length !== 4) {
      throw new Error(`Invalid Bayer calibration: blackLevel array length (${sensor.blackLevel.length}) must be 1 or 4 matching 2x2 CFA pattern.`);
    }
    for (const b of sensor.blackLevel) {
      if (!Number.isFinite(b) || b < 0) {
        throw new Error(`Invalid Bayer calibration: blackLevel elements must be non-negative finite numbers, got ${b}.`);
      }
    }
  }

  const blackLevelArr = Array.isArray(sensor.blackLevel) ? sensor.blackLevel : undefined;
  const hasArrayBlackLevel = blackLevelArr !== undefined && blackLevelArr.length > 0;
  let defaultBLevel = 0;
  if (typeof sensor.blackLevel === 'number') {
    defaultBLevel = sensor.blackLevel;
  } else if (blackLevelArr && blackLevelArr.length === 1) {
    defaultBLevel = blackLevelArr[0];
  }
  const maxBLevel = blackLevelArr && blackLevelArr.length > 0 ? Math.max(...blackLevelArr) : defaultBLevel;
  const wLevel = sensor.whiteLevel !== undefined ? sensor.whiteLevel : defaultWhiteLevel;

  if (wLevel <= maxBLevel) {
    throw new Error(
      `Invalid Bayer calibration: whiteLevel (${wLevel}) must be strictly greater than blackLevel (${maxBLevel}).`
    );
  }

  return { defaultBLevel, maxBLevel, wLevel, hasArrayBlackLevel, blackLevelArr };
}

/**
 * Interpolates between dual illuminant color calibration matrices (Illuminant A and Illuminant D65)
 * using reciprocal color temperature (Mired) weighting per ISO 12234-2 / DNG specifications.
 */
export function interpolateDualIlluminantColorMatrix(
  cctKelvin: number,
  matrixA?: Matrix3x3,
  matrixD65?: Matrix3x3
): Matrix3x3 {
  if (matrixA && !matrixD65) return [...matrixA];
  const matA = matrixA ?? STANDARD_ILLUMINANT_A_COLOR_MATRIX;
  const matD65 = matrixD65 ?? DEFAULT_D65_COLOR_MATRIX;

  const safeCct = typeof cctKelvin === 'number' && Number.isFinite(cctKelvin) && cctKelvin > 0 ? cctKelvin : STANDARD_ILLUMINANT_D65_CCT;
  const clampedCct = Math.max(1000, Math.min(25000, safeCct));
  const miredTarget = 1000000 / clampedCct;
  const miredA = 1000000 / STANDARD_ILLUMINANT_A_CCT;
  const miredD65 = 1000000 / STANDARD_ILLUMINANT_D65_CCT;

  let weightA: number;
  if (miredTarget >= miredA) {
    weightA = 1.0;
  } else if (miredTarget <= miredD65) {
    weightA = 0.0;
  } else {
    const denom = miredA - miredD65;
    weightA = Math.abs(denom) > 1e-6 ? (miredTarget - miredD65) / denom : 0.5;
  }
  const weightD65 = 1.0 - weightA;

  return [
    weightA * matA[0] + weightD65 * matD65[0],
    weightA * matA[1] + weightD65 * matD65[1],
    weightA * matA[2] + weightD65 * matD65[2],
    weightA * matA[3] + weightD65 * matD65[3],
    weightA * matA[4] + weightD65 * matD65[4],
    weightA * matA[5] + weightD65 * matD65[5],
    weightA * matA[6] + weightD65 * matD65[6],
    weightA * matA[7] + weightD65 * matD65[7],
    weightA * matA[8] + weightD65 * matD65[8],
  ];
}

/** Estimates Correlated Color Temperature (CCT in Kelvin) from raw sensor white balance gains. */
export function estimateCctFromWhiteBalance(wb: [number, number, number]): number {
  if (!Array.isArray(wb) || wb.length < 3) return 5500;
  const [rGain, gGain, bGain] = wb;
  const r = typeof rGain === 'number' && !Number.isNaN(rGain) && rGain > 0 ? rGain : 1.0;
  const g = typeof gGain === 'number' && !Number.isNaN(gGain) && gGain > 0 ? gGain : 1.0;
  const b = typeof bGain === 'number' && !Number.isNaN(bGain) && bGain > 0 ? bGain : 1.0;

  const ratio = (b / g) / (r / g);
  const mired = 350.14 - ((ratio - 2.0) / (0.7 - 2.0)) * (350.14 - 153.75);
  const cct = 1000000 / Math.max(80, Math.min(500, mired));
  return Math.round(Math.max(2000, Math.min(12000, cct)));
}

/** IEC 61966-2-1 standard non-linear sRGB transfer characteristic (gamma curve). */
export function applyIec61966SrgbGamma(v: number): number {
  const clamped = Math.max(0, Math.min(1, v));
  if (clamped <= 0.0031308) return 12.92 * clamped;
  return 1.055 * Math.pow(clamped, 1.0 / 2.4) - 0.055;
}

/** Inverse IEC 61966-2-1 sRGB transfer characteristic, converting non-linear sRGB to linear radiance. */
export function inverseIec61966SrgbGamma(v: number): number {
  const clamped = Math.max(0, Math.min(1, v));
  if (clamped <= 0.04045) return clamped / 12.92;
  return Math.pow((clamped + 0.055) / 1.055, 2.4);
}

function resolveEffectiveCct(cctKelvin: number | undefined, whiteBalance: [number, number, number] | undefined): number {
  if (typeof cctKelvin === 'number' && !Number.isNaN(cctKelvin) && cctKelvin > 0) return cctKelvin;
  return whiteBalance ? estimateCctFromWhiteBalance(whiteBalance) : 5500;
}

function pickDualIlluminantMatrix(
  m1: Matrix3x3 | undefined,
  m2: Matrix3x3 | undefined,
  cctKelvin: number | undefined,
  whiteBalance: [number, number, number] | undefined
): Matrix3x3 | undefined {
  if (m1 && m2) return interpolateDualIlluminantColorMatrix(resolveEffectiveCct(cctKelvin, whiteBalance), m1, m2);
  return m1 ?? m2;
}

function isDiagonal3x3(m: Matrix3x3): boolean {
  return m[1] === 0 && m[2] === 0 && m[3] === 0 && m[5] === 0 && m[6] === 0 && m[7] === 0;
}

/** Resolves 3x3 color matrix mapping sensor radiance to sRGB for Bayer demosaicing engines. */
export function resolveBayerColorMatrix(sensor: BayerSensorData): Matrix3x3 | null {
  const { colorMatrix, forwardMatrix1, forwardMatrix2, colorMatrix1, colorMatrix2, cctKelvin, whiteBalance, applySrgbGamma } = sensor;
  if (colorMatrix) return colorMatrix;

  const fMat = pickDualIlluminantMatrix(forwardMatrix1, forwardMatrix2, cctKelvin, whiteBalance);
  if (fMat) return multiply3x3(XYZ_D50_TO_SRGB_MATRIX, fMat);

  const cm = pickDualIlluminantMatrix(colorMatrix1, colorMatrix2, cctKelvin, whiteBalance);
  if (cm) {
    if (!isDiagonal3x3(cm)) {
      const inv = invert3x3(cm);
      if (inv) return multiply3x3(XYZ_D50_TO_SRGB_MATRIX, inv);
    }
    return cm;
  }

  if (typeof cctKelvin === 'number' && !Number.isNaN(cctKelvin) && cctKelvin > 0) {
    return interpolateDualIlluminantColorMatrix(cctKelvin);
  }
  return applySrgbGamma ? DEFAULT_D65_COLOR_MATRIX : null;
}

/** Parity-preserving symmetric reflection for Bayer grid coordinates. */
export function mirrorBayerCoord(v: number, max: number): number {
  if (max <= 1) return 0;
  while (v < 0 || v >= max) {
    if (v < 0) v = -v;
    else if (v >= max) v = 2 * (max - 1) - v;
  }
  return v;
}

function median25(a: Float32Array): number {
  let left = 0;
  let right = 24;
  while (left < right) {
    const pivot = a[(left + right) >> 1];
    let i = left;
    let j = right;
    do {
      while (a[i] < pivot) i++;
      while (pivot < a[j]) j--;
      if (i <= j) {
        const tmp = a[i];
        a[i] = a[j];
        a[j] = tmp;
        i++;
        j--;
      }
    } while (i <= j);
    if (j < 12) left = i;
    if (12 < i) right = j;
  }
  return a[12];
}

function runFalseColorPass(
  currR: Float32Array,
  currB: Float32Array,
  width: number,
  height: number
): { nextR: Float32Array; nextB: Float32Array } {
  const nextR = new Float32Array(width * height);
  const nextB = new Float32Array(width * height);
  const winR = new Float32Array(25);
  const winB = new Float32Array(25);
  for (let y = 0; y < height; y++) {
    const yInterior = y >= 2 && y < height - 2;
    for (let x = 0; x < width; x++) {
      const interior = yInterior && x >= 2 && x < width - 2;
      let count = 0;
      for (let dy = -2; dy <= 2; dy++) {
        const rowOffset = (interior ? y + dy : mirrorBayerCoord(y + dy, height)) * width;
        for (let dx = -2; dx <= 2; dx++) {
          const nIdx = rowOffset + (interior ? x + dx : mirrorBayerCoord(x + dx, width));
          winR[count] = currR[nIdx];
          winB[count] = currB[nIdx];
          count++;
        }
      }
      const outIdx = y * width + x;
      nextR[outIdx] = median25(winR);
      nextB[outIdx] = median25(winB);
    }
  }
  return { nextR, nextB };
}

/** Applies 5x5 adaptive median filtering on chrominance difference planes (R - G and B - G). */
export function applyFalseColorSuppression(
  redDiff: Float32Array,
  blueDiff: Float32Array,
  width: number,
  height: number,
  passes: number = 1
): { filteredRedDiff: Float32Array; filteredBlueDiff: Float32Array } {
  let currR = redDiff;
  let currB = blueDiff;
  const numPasses = Math.max(1, Math.min(5, Math.round(passes)));
  for (let p = 0; p < numPasses; p++) {
    const { nextR, nextB } = runFalseColorPass(currR, currB, width, height);
    currR = nextR;
    currB = nextB;
  }
  return { filteredRedDiff: currR, filteredBlueDiff: currB };
}

/** Gradient-directed adaptive Bayer CFA demosaicing. */
export function demosaicBayerCfa(sensor: BayerSensorData): {
  data: Buffer;
  floatData?: Float32Array;
  width: number;
  height: number;
} {
  if (sensor.demosaicMethod === 'ahd') return demosaicAhdBayerCfa(sensor);
  if (sensor.demosaicMethod === 'rcd') return demosaicRcdBayerCfa(sensor);
  return demosaicAmazeBayerCfa(sensor);
}

export { decodeLosslessJpegStrip };

const SENSOR_INFLATE_SLACK_BYTES = 1024 * 1024;
const MAX_IFD_STRIP_COUNT = 65_536;
const SUPPORTED_RAW_COMPRESSIONS = new Set([1, 7, 8, 34892]);
const VALID_BAYER_PATTERNS = new Set<string>(['RGGB', 'BGGR', 'GRBG', 'GBRG']);

function inflateSensorChunk(chunk: Buffer, expectedBytes: number): Buffer {
  try {
    return zlib.inflateSync(chunk, { maxOutputLength: expectedBytes + SENSOR_INFLATE_SLACK_BYTES });
  } catch (err) {
    if (err instanceof RangeError) {
      throw new InvalidRawSensorError(`Deflate sensor strip inflates to more than the ${expectedBytes} bytes its dimensions allow.`);
    }
    throw err;
  }
}

type ParsedCfaPattern = BayerPattern | 'UNKNOWN';

interface TiffRawTagData {
  width?: number;
  height?: number;
  bitsPerSample?: number;
  compression?: number;
  stripOffsets?: number[];
  stripByteCounts?: number[];
  rowsPerStrip?: number;
  tileWidth?: number;
  tileLength?: number;
  tileOffsets?: number[];
  tileByteCounts?: number[];
  cfaPattern?: ParsedCfaPattern;
  subIfds?: number[];
  blackLevel?: number | number[];
  whiteLevel?: number;
  asShotNeutral?: [number, number, number];
  colorMatrix1?: Matrix3x3;
  colorMatrix2?: Matrix3x3;
  forwardMatrix1?: Matrix3x3;
  forwardMatrix2?: Matrix3x3;
  activeArea?: [number, number, number, number];
  defaultCropOrigin?: [number, number];
  defaultCropSize?: [number, number];
  calibrationIlluminant1?: number;
  calibrationIlluminant2?: number;
  cctKelvin?: number;
}

interface TiffReader {
  buffer: Buffer;
  isLE: boolean;
  read16(off: number): number;
  read32(off: number): number;
}

function classifyBayerBytes(p: Uint8Array): ParsedCfaPattern {
  if (p[0] === 0 && p[1] === 1 && p[2] === 1 && p[3] === 2) return 'RGGB';
  if (p[0] === 2 && p[1] === 1 && p[2] === 1 && p[3] === 0) return 'BGGR';
  if (p[0] === 1 && p[1] === 0 && p[2] === 2 && p[3] === 1) return 'GRBG';
  if (p[0] === 1 && p[1] === 2 && p[2] === 0 && p[3] === 1) return 'GBRG';
  return 'UNKNOWN';
}

function readCfaPatternTag(reader: TiffReader, valOff: number): ParsedCfaPattern {
  let bytes = reader.buffer.subarray(valOff, valOff + 4);
  const inline = classifyBayerBytes(bytes);
  if (inline !== 'UNKNOWN') return inline;
  const ptr = reader.read32(valOff);
  if (ptr > 0 && ptr + 4 <= reader.buffer.length) {
    bytes = reader.buffer.subarray(ptr, ptr + 4);
  }
  return classifyBayerBytes(bytes);
}

function readTagPair(reader: TiffReader, type: number, count: number, valOff: number): [number, number] | undefined {
  if (type === 5 || type === 10) {
    const r = readIfdRationalArray(reader.buffer, reader.isLE, type, count, valOff, 16);
    return r.length >= 2 ? [Math.round(r[0]), Math.round(r[1])] : undefined;
  }
  const nums = readIfdNumberArray(reader.buffer, reader.isLE, type, count, valOff, 16);
  return nums.length >= 2 ? [nums[0], nums[1]] : undefined;
}

function readTagMatrix(reader: TiffReader, type: number, count: number, valOff: number): Matrix3x3 | undefined {
  const rationals = readIfdRationalArray(reader.buffer, reader.isLE, type, count, valOff, 64);
  return rationals.length >= 9 ? (rationals.slice(0, 9) as Matrix3x3) : undefined;
}

function readIfdScalar(reader: TiffReader, type: number, valOff: number): number {
  if (type === 3) return reader.read16(valOff);
  if (type === 4) return reader.read32(valOff);
  if (type === 1) return reader.buffer.readUInt8(valOff);
  return reader.read32(valOff);
}

function applyDngIfdTag(data: TiffRawTagData, reader: TiffReader, tag: number, type: number, count: number, valOff: number): void {
  switch (tag) {
    case 50710: {
      const nums = readIfdNumberArray(reader.buffer, reader.isLE, type, count, valOff, 16);
      if (nums.length >= 4) data.activeArea = [nums[0], nums[1], nums[2], nums[3]];
      break;
    }
    case 50714: {
      const vals = type === 5 || type === 10
        ? readIfdRationalArray(reader.buffer, reader.isLE, type, count, valOff, 256)
        : readIfdNumberArray(reader.buffer, reader.isLE, type, count, valOff, 256);
      if (vals.length === 1) data.blackLevel = vals[0];
      else if (vals.length > 1) data.blackLevel = vals;
      break;
    }
    case 50717: data.whiteLevel = readIfdScalar(reader, type, valOff); break;
    case 50719: data.defaultCropOrigin = readTagPair(reader, type, count, valOff) ?? data.defaultCropOrigin; break;
    case 50720: data.defaultCropSize = readTagPair(reader, type, count, valOff) ?? data.defaultCropSize; break;
    case 50721: data.colorMatrix1 = readTagMatrix(reader, type, count, valOff) ?? data.colorMatrix1; break;
    case 50722: data.colorMatrix2 = readTagMatrix(reader, type, count, valOff) ?? data.colorMatrix2; break;
    case 50728: {
      const r = readIfdRationalArray(reader.buffer, reader.isLE, type, count, valOff, 16);
      if (r.length >= 3) data.asShotNeutral = [r[0], r[1], r[2]];
      break;
    }
    case 50738: data.forwardMatrix1 = readTagMatrix(reader, type, count, valOff) ?? data.forwardMatrix1; break;
    case 50739: data.forwardMatrix2 = readTagMatrix(reader, type, count, valOff) ?? data.forwardMatrix2; break;
    case 50778: data.calibrationIlluminant1 = readIfdScalar(reader, type, valOff); break;
    case 50779: data.calibrationIlluminant2 = readIfdScalar(reader, type, valOff); break;
  }
}

function applyBaselineIfdTag(data: TiffRawTagData, reader: TiffReader, tag: number, type: number, count: number, valOff: number): void {
  switch (tag) {
    case 256: data.width = readIfdScalar(reader, type, valOff); break;
    case 257: data.height = readIfdScalar(reader, type, valOff); break;
    case 258: data.bitsPerSample = readIfdScalar(reader, type, valOff); break;
    case 259: data.compression = readIfdScalar(reader, type, valOff); break;
    case 273: data.stripOffsets = readIfdNumberArray(reader.buffer, reader.isLE, type, count, valOff, MAX_IFD_STRIP_COUNT); break;
    case 278: data.rowsPerStrip = readIfdScalar(reader, type, valOff); break;
    case 279: data.stripByteCounts = readIfdNumberArray(reader.buffer, reader.isLE, type, count, valOff, MAX_IFD_STRIP_COUNT); break;
    case 322: data.tileWidth = readIfdScalar(reader, type, valOff); break;
    case 323: data.tileLength = readIfdScalar(reader, type, valOff); break;
    case 324: data.tileOffsets = readIfdNumberArray(reader.buffer, reader.isLE, type, count, valOff, MAX_IFD_STRIP_COUNT); break;
    case 325: data.tileByteCounts = readIfdNumberArray(reader.buffer, reader.isLE, type, count, valOff, MAX_IFD_STRIP_COUNT); break;
    case 330: data.subIfds = readIfdNumberArray(reader.buffer, reader.isLE, type, count, valOff, 256); break;
    case 33422: data.cfaPattern = readCfaPatternTag(reader, valOff); break;
    default: applyDngIfdTag(data, reader, tag, type, count, valOff); break;
  }
}

function parseTiffRawIfd(reader: TiffReader, offset: number): TiffRawTagData {
  const data: TiffRawTagData = {};
  if (offset + 2 > reader.buffer.length) return data;
  const entryCount = reader.read16(offset);
  let curr = offset + 2;
  for (let i = 0; i < entryCount; i++) {
    if (curr + 12 > reader.buffer.length) break;
    const tag = reader.read16(curr);
    const type = reader.read16(curr + 2);
    const count = reader.read32(curr + 4);
    applyBaselineIfdTag(data, reader, tag, type, count, curr + 8);
    curr += 12;
  }
  return data;
}

function hasRawPayload(d: TiffRawTagData): boolean {
  return Boolean(
    d.width &&
      d.height &&
      ((d.stripOffsets && d.stripOffsets.length > 0) || (d.tileOffsets && d.tileOffsets.length > 0))
  );
}

function collectTopLevelIfdOffsets(reader: TiffReader): number[] {
  let ifdOffset = reader.read32(4);
  const ifdOffsets: number[] = [];
  while (ifdOffset > 0 && ifdOffset < reader.buffer.length - 2 && ifdOffsets.length < 10) {
    ifdOffsets.push(ifdOffset);
    const count = reader.read16(ifdOffset);
    const nextPtrOffset = ifdOffset + 2 + count * 12;
    if (nextPtrOffset + 4 <= reader.buffer.length) {
      ifdOffset = reader.read32(nextPtrOffset);
    } else {
      break;
    }
  }
  return ifdOffsets;
}

function mergeRootDngMetadata(chosen: TiffRawTagData, root: TiffRawTagData): void {
  chosen.blackLevel = chosen.blackLevel ?? root.blackLevel;
  chosen.whiteLevel = chosen.whiteLevel ?? root.whiteLevel;
  chosen.asShotNeutral = chosen.asShotNeutral ?? root.asShotNeutral;
  chosen.colorMatrix1 = chosen.colorMatrix1 ?? root.colorMatrix1;
  chosen.colorMatrix2 = chosen.colorMatrix2 ?? root.colorMatrix2;
  chosen.forwardMatrix1 = chosen.forwardMatrix1 ?? root.forwardMatrix1;
  chosen.forwardMatrix2 = chosen.forwardMatrix2 ?? root.forwardMatrix2;
  chosen.activeArea = chosen.activeArea ?? root.activeArea;
  chosen.defaultCropOrigin = chosen.defaultCropOrigin ?? root.defaultCropOrigin;
  chosen.defaultCropSize = chosen.defaultCropSize ?? root.defaultCropSize;
  chosen.calibrationIlluminant1 = chosen.calibrationIlluminant1 ?? root.calibrationIlluminant1;
  chosen.calibrationIlluminant2 = chosen.calibrationIlluminant2 ?? root.calibrationIlluminant2;
  chosen.cfaPattern = chosen.cfaPattern ?? root.cfaPattern;
}

function selectRawIfd(reader: TiffReader): TiffRawTagData | null {
  const ifdOffsets = collectTopLevelIfdOffsets(reader);
  let chosen: TiffRawTagData | null = null;
  let rootParsed: TiffRawTagData | null = null;

  for (const off of ifdOffsets) {
    const parsed = parseTiffRawIfd(reader, off);
    if (!rootParsed) rootParsed = parsed;
    for (const subOff of parsed.subIfds ?? []) {
      const subParsed = parseTiffRawIfd(reader, subOff);
      if (hasRawPayload(subParsed)) {
        chosen = subParsed;
        break;
      }
    }
    if (!chosen && hasRawPayload(parsed)) chosen = parsed;
    if (chosen) break;
  }

  if (chosen && rootParsed && chosen !== rootParsed) {
    mergeRootDngMetadata(chosen, rootParsed);
  }
  return chosen;
}

interface DecodedSensorChunk {
  data: Uint16Array | Uint8Array;
  width?: number;
  height?: number;
  bpp: number;
}

function decodeSensorChunk(
  chunk: Buffer,
  chosen: TiffRawTagData,
  isLE: boolean,
  expW: number,
  expH: number
): DecodedSensorChunk {
  const bpp = chosen.bitsPerSample || 8;
  const bytesPerPixel = bpp > 8 ? 2 : 1;
  let activeChunk = chunk;
  if (chosen.compression === 8) {
    activeChunk = inflateSensorChunk(chunk, expW * expH * Math.ceil(bpp / 8));
  } else if (activeChunk.length >= 4 && activeChunk[0] === 0xff && activeChunk[1] === 0xd8) {
    const lj92 = decodeLosslessJpegStrip(activeChunk, { width: expW, height: expH });
    if (lj92) return { data: lj92.data, width: lj92.width, height: lj92.height, bpp: lj92.bpp };
  }

  if (bpp > 8 && (bpp === 10 || bpp === 12 || bpp === 14) && activeChunk.length < expW * expH * 2) {
    return { data: unpackRawSensorBits(activeChunk, expW, expH, bpp, isLE), width: expW, height: expH, bpp };
  }

  const maxPixels = expW * expH;
  const data =
    bpp > 8
      ? new Uint16Array(activeChunk.buffer, activeChunk.byteOffset, Math.min(maxPixels, Math.floor(activeChunk.length / 2)))
      : new Uint8Array(activeChunk.buffer, activeChunk.byteOffset, Math.min(maxPixels, activeChunk.length));
  return { data, width: expW, height: expH, bpp };
}

function assembleTiledSensor(
  buffer: Buffer,
  chosen: TiffRawTagData,
  isLE: boolean
): { data: Uint16Array | Uint8Array; width: number; height: number; bpp: number } {
  const width = chosen.width!;
  const height = chosen.height!;
  const bpp = chosen.bitsPerSample || 8;
  const bytesPerPixel = bpp > 8 ? 2 : 1;
  const tw = chosen.tileWidth || width;
  const th = chosen.tileLength || height;
  const tilesAcross = Math.ceil(width / tw);
  const tilesDown = Math.ceil(height / th);
  const assembled = bpp > 8 ? new Uint16Array(width * height) : new Uint8Array(width * height);
  const tileOffsets = chosen.tileOffsets!;
  let sensorBpp = bpp;

  for (let ty = 0; ty < tilesDown; ty++) {
    for (let tx = 0; tx < tilesAcross; tx++) {
      const tileIdx = ty * tilesAcross + tx;
      if (tileIdx >= tileOffsets.length) continue;
      const tileOff = tileOffsets[tileIdx];
      const tileLen = (chosen.tileByteCounts && chosen.tileByteCounts[tileIdx]) || tw * th * bytesPerPixel;
      const end = Math.min(buffer.length, tileOff + tileLen);
      if (tileOff >= end) continue;

      const tileDecoded = decodeSensorChunk(buffer.subarray(tileOff, end), chosen, isLE, tw, th);
      const actualTw = tileDecoded.width || tw;
      const actualTh = tileDecoded.height || th;
      sensorBpp = tileDecoded.bpp;
      const rowCount = Math.min(actualTh, height - ty * th);
      const colCount = Math.min(actualTw, width - tx * tw);
      for (let r = 0; r < rowCount; r++) {
        const srcStart = r * actualTw;
        const dstStart = (ty * th + r) * width + tx * tw;
        assembled.set(tileDecoded.data.subarray(srcStart, srcStart + colCount), dstStart);
      }
    }
  }
  return { data: assembled, width, height, bpp: sensorBpp };
}

function assembleStrippedSensor(
  buffer: Buffer,
  chosen: TiffRawTagData,
  isLE: boolean
): { data: Uint16Array | Uint8Array; width: number; height: number; bpp: number } {
  const width = chosen.width!;
  const height = chosen.height!;
  const bpp = chosen.bitsPerSample || 8;
  const bytesPerPixel = bpp > 8 ? 2 : 1;
  const stripOffsets = chosen.stripOffsets!;
  const stripCount = stripOffsets.length;
  const rowsPerStrip = chosen.rowsPerStrip || Math.ceil(height / stripCount);

  if (stripCount === 1) {
    const stripOffset = stripOffsets[0];
    const byteCount = (chosen.stripByteCounts && chosen.stripByteCounts[0]) || width * height * bytesPerPixel;
    const end = Math.min(buffer.length, stripOffset + byteCount);
    const decoded = decodeSensorChunk(buffer.subarray(stripOffset, end), chosen, isLE, width, height);
    return { data: decoded.data, width: decoded.width || width, height: decoded.height || height, bpp: decoded.bpp };
  }

  const assembled = bpp > 8 ? new Uint16Array(width * height) : new Uint8Array(width * height);
  let currentRow = 0;
  let sensorBpp = bpp;
  for (let sIdx = 0; sIdx < stripCount && currentRow < height; sIdx++) {
    const sOff = stripOffsets[sIdx];
    const sBytes = (chosen.stripByteCounts && chosen.stripByteCounts[sIdx]) || width * rowsPerStrip * bytesPerPixel;
    const end = Math.min(buffer.length, sOff + sBytes);
    if (sOff >= end) continue;

    const stripRows = Math.min(rowsPerStrip, height - currentRow);
    const decoded = decodeSensorChunk(buffer.subarray(sOff, end), chosen, isLE, width, stripRows);
    const actualRows = decoded.height || stripRows;
    sensorBpp = decoded.bpp;
    const copyPixels = Math.min(actualRows * width, (height - currentRow) * width, decoded.data.length);
    assembled.set(decoded.data.subarray(0, copyPixels), currentRow * width);
    currentRow += actualRows;
  }
  return { data: assembled, width, height, bpp: sensorBpp };
}

function resolveDngColorMatrix(
  chosen: TiffRawTagData,
  whiteBalance: [number, number, number] | undefined
): Matrix3x3 | undefined {
  if (chosen.forwardMatrix1) {
    const fwd = chosen.forwardMatrix2
      ? interpolateDualIlluminantColorMatrix(resolveEffectiveCct(chosen.cctKelvin, whiteBalance), chosen.forwardMatrix1, chosen.forwardMatrix2)
      : chosen.forwardMatrix1;
    return multiply3x3(XYZ_D50_TO_SRGB_MATRIX, fwd);
  }
  if (chosen.colorMatrix1) {
    const cm = chosen.colorMatrix2
      ? interpolateDualIlluminantColorMatrix(resolveEffectiveCct(chosen.cctKelvin, whiteBalance), chosen.colorMatrix1, chosen.colorMatrix2)
      : chosen.colorMatrix1;
    const inv = invert3x3(cm);
    if (!inv) throw new Error('Invalid DNG ColorMatrix: matrix is singular or non-invertible.');
    return multiply3x3(XYZ_D50_TO_SRGB_MATRIX, inv);
  }
  return undefined;
}

function applyDngCrop(
  chosen: TiffRawTagData,
  rgb: Buffer,
  rgbFloat: Float32Array,
  rgb16: Uint16Array,
  width: number,
  height: number
): { rgb: Buffer; rgbFloat: Float32Array; rgb16: Uint16Array; width: number; height: number } {
  let cropX = 0;
  let cropY = 0;
  let cropW = width;
  let cropH = height;

  if (chosen.defaultCropOrigin && chosen.defaultCropSize) {
    cropX = Math.max(0, Math.min(width - 1, chosen.defaultCropOrigin[0]));
    cropY = Math.max(0, Math.min(height - 1, chosen.defaultCropOrigin[1]));
    cropW = Math.max(1, Math.min(width - cropX, chosen.defaultCropSize[0]));
    cropH = Math.max(1, Math.min(height - cropY, chosen.defaultCropSize[1]));
  } else if (chosen.activeArea && chosen.activeArea.length >= 4) {
    const [top, left, bottom, right] = chosen.activeArea;
    cropY = Math.max(0, Math.min(height - 1, top));
    cropX = Math.max(0, Math.min(width - 1, left));
    cropH = Math.max(1, Math.min(height - cropY, bottom - top));
    cropW = Math.max(1, Math.min(width - cropX, right - left));
  }

  if (cropX === 0 && cropY === 0 && cropW === width && cropH === height) {
    return { rgb, rgbFloat, rgb16, width, height };
  }

  const croppedBuffer = Buffer.alloc(cropW * cropH * 3);
  const croppedFloat = new Float32Array(cropW * cropH * 3);
  const cropped16 = new Uint16Array(cropW * cropH * 3);
  for (let row = 0; row < cropH; row++) {
    const srcOff = ((cropY + row) * width + cropX) * 3;
    const dstOff = row * cropW * 3;
    rgb.copy(croppedBuffer, dstOff, srcOff, srcOff + cropW * 3);
    croppedFloat.set(rgbFloat.subarray(srcOff, srcOff + cropW * 3), dstOff);
    cropped16.set(rgb16.subarray(srcOff, srcOff + cropW * 3), dstOff);
  }
  return { rgb: croppedBuffer, rgbFloat: croppedFloat, rgb16: cropped16, width: cropW, height: cropH };
}

function resolveAsShotWhiteBalance(asShotNeutral?: readonly number[]): [number, number, number] | undefined {
  if (!asShotNeutral || asShotNeutral.length < 3) return undefined;
  const [nR, nG, nB] = asShotNeutral;
  if (nR > 0 && nG > 0 && nB > 0) return [1 / nR, 1 / nG, 1 / nB];
  return undefined;
}

/** Decodes camera RAW sensor Bayer data from TIFF/DNG or raw Bayer frames. */
export function decodeRawBayerSensor(
  buffer: Buffer,
  _formatHint?: string,
  options?: ConversionOptions
): { rgb: Buffer; rgbFloat?: Float32Array; rgb16?: Uint16Array; width: number; height: number } | null {
  if (!buffer || buffer.length < 16) return null;

  const isLE = buffer[0] === 0x49 && buffer[1] === 0x49;
  const isBE = buffer[0] === 0x4d && buffer[1] === 0x4d;
  if (!isLE && !isBE) return null;

  const reader: TiffReader = {
    buffer,
    isLE,
    read16: (off) => (isLE ? buffer.readUInt16LE(off) : buffer.readUInt16BE(off)),
    read32: (off) => (isLE ? buffer.readUInt32LE(off) : buffer.readUInt32BE(off)),
  };
  const magic = reader.read16(2);
  if (magic !== 42 && magic !== 0x55) return null;

  const chosen = selectRawIfd(reader);
  if (!chosen || !chosen.width || !chosen.height) return null;

  if (chosen.compression !== undefined && !SUPPORTED_RAW_COMPRESSIONS.has(chosen.compression)) {
    throw new UnsupportedRawCompressionError(
      `Unsupported RAW/DNG compression format (tag 259 = ${chosen.compression}). Only uncompressed (1), JPEG (7), Deflate (8), and Lossless JPEG (34892) are supported.`
    );
  }
  if (chosen.cfaPattern && !VALID_BAYER_PATTERNS.has(chosen.cfaPattern)) {
    throw new UnsupportedRawCompressionError(
      `Unsupported sensor pattern '${chosen.cfaPattern}': non-Bayer sensors (such as Fuji X-Trans or Foveon) are not supported.`
    );
  }

  assertInputPixels(chosen.width, chosen.height);
  assertPixelBudget(chosen.width, chosen.height, RAW_SENSOR_PIXEL_BUDGET);

  let assembled: { data: Uint16Array | Uint8Array; width: number; height: number; bpp: number };
  if (chosen.tileOffsets && chosen.tileOffsets.length > 0) {
    assembled = assembleTiledSensor(buffer, chosen, isLE);
  } else if (chosen.stripOffsets && chosen.stripOffsets.length > 0) {
    assembled = assembleStrippedSensor(buffer, chosen, isLE);
  } else {
    return null;
  }

  const whiteBalance = resolveAsShotWhiteBalance(chosen.asShotNeutral);
  const opts = options ?? {};
  const pattern: BayerPattern = chosen.cfaPattern && chosen.cfaPattern !== 'UNKNOWN' ? chosen.cfaPattern : 'RGGB';
  const linearRes = processFloat32LinearPipeline(
    {
      width: assembled.width,
      height: assembled.height,
      pattern,
      data: assembled.data,
      bitsPerSample: assembled.bpp,
      blackLevel: chosen.blackLevel,
      whiteLevel: chosen.whiteLevel,
      asShotNeutral: chosen.asShotNeutral,
      whiteBalance,
      colorMatrix: resolveDngColorMatrix(chosen, whiteBalance),
      colorMatrix1: chosen.colorMatrix1,
      colorMatrix2: chosen.colorMatrix2,
      forwardMatrix1: chosen.forwardMatrix1,
      forwardMatrix2: chosen.forwardMatrix2,
      activeArea: chosen.activeArea,
      defaultCropOrigin: chosen.defaultCropOrigin,
      defaultCropSize: chosen.defaultCropSize,
      cctKelvin: opts.kelvin || chosen.cctKelvin,
      tint: opts.tint,
      applySrgbGamma: opts.targetColorSpace !== 'linear',
      falseColorSuppression: opts.falseColorSuppression,
      demosaicMethod: opts.demosaicMethod,
      highlightReconstruction: opts.highlightReconstruction,
      targetColorSpace: opts.targetColorSpace,
    },
    options
  );

  return applyDngCrop(chosen, linearRes.rgb8, linearRes.rgbFloat, linearRes.rgb16, assembled.width, assembled.height);
}
