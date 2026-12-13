/**
 * Shared output stage of the in-process camera RAW decoders: a 3x3 colour matrix on linear 16-bit
 * RGB followed by the IEC 61966-2-1 sRGB transfer curve, producing the 16-bit gamma-encoded RGB
 * the image pipeline encodes to every target.
 */

export type Matrix3x3 = readonly [number, number, number, number, number, number, number, number, number];

export const RGB_CHANNELS = 3;
export const MAX_SAMPLE_16 = 65535;
const LINEAR_LEVELS = MAX_SAMPLE_16 + 1;
const SRGB_LINEAR_THRESHOLD = 0.0031308;
const SRGB_LINEAR_SLOPE = 12.92;
const SRGB_SCALE = 1.055;
const SRGB_OFFSET = 0.055;
const SRGB_EXPONENT = 1 / 2.4;

let srgbEncodeTable: Uint16Array | null = null;

/** 65536-entry table mapping a linear 16-bit level to its sRGB-encoded 16-bit level. */
function getSrgbEncodeTable(): Uint16Array {
  if (srgbEncodeTable) return srgbEncodeTable;
  const table = new Uint16Array(LINEAR_LEVELS);
  for (let level = 0; level < LINEAR_LEVELS; level += 1) {
    const linear = level / MAX_SAMPLE_16;
    const encoded =
      linear <= SRGB_LINEAR_THRESHOLD
        ? SRGB_LINEAR_SLOPE * linear
        : SRGB_SCALE * Math.pow(linear, SRGB_EXPONENT) - SRGB_OFFSET;
    table[level] = Math.round(encoded * MAX_SAMPLE_16);
  }
  srgbEncodeTable = table;
  return table;
}

/** Matrix product a * b of two row-major 3x3 matrices. */
export function multiply3x3(a: Matrix3x3, b: Matrix3x3): Matrix3x3 {
  return [
    a[0] * b[0] + a[1] * b[3] + a[2] * b[6],
    a[0] * b[1] + a[1] * b[4] + a[2] * b[7],
    a[0] * b[2] + a[1] * b[5] + a[2] * b[8],
    a[3] * b[0] + a[4] * b[3] + a[5] * b[6],
    a[3] * b[1] + a[4] * b[4] + a[5] * b[7],
    a[3] * b[2] + a[4] * b[5] + a[5] * b[8],
    a[6] * b[0] + a[7] * b[3] + a[8] * b[6],
    a[6] * b[1] + a[7] * b[4] + a[8] * b[7],
    a[6] * b[2] + a[7] * b[5] + a[8] * b[8],
  ];
}

/**
 * Converts interleaved linear 16-bit RGB in place: applies the matrix (sensor RGB to linear sRGB),
 * clamps to the 16-bit range and encodes with the sRGB transfer curve.
 */
export function applyMatrixAndSrgbEncode(rgb: Uint16Array, matrix: Matrix3x3): void {
  const table = getSrgbEncodeTable();
  const [m0, m1, m2, m3, m4, m5, m6, m7, m8] = matrix;
  if (m0 === 1 && m1 === 0 && m2 === 0 && m3 === 0 && m4 === 1 && m5 === 0 && m6 === 0 && m7 === 0 && m8 === 1) {
    // The identity maps every 16-bit sample to itself (1 * r + 0 * g + 0 * b is exactly r), so only the curve is left.
    const whole = rgb.length - (rgb.length % RGB_CHANNELS);
    for (let i = 0; i < whole; i += 1) rgb[i] = table[rgb[i]];
    return;
  }
  for (let i = 0; i + 2 < rgb.length; i += RGB_CHANNELS) {
    const r = rgb[i];
    const g = rgb[i + 1];
    const b = rgb[i + 2];
    rgb[i] = table[clamp16(m0 * r + m1 * g + m2 * b)];
    rgb[i + 1] = table[clamp16(m3 * r + m4 * g + m5 * b)];
    rgb[i + 2] = table[clamp16(m6 * r + m7 * g + m8 * b)];
  }
}

/** Clamps a number to the 16-bit sample range. */
export function clamp16(value: number): number {
  if (value <= 0) return 0;
  if (value >= MAX_SAMPLE_16) return MAX_SAMPLE_16;
  return Math.round(value);
}

/** Linear level a mid-grey (18%) scene average is rendered at. */
const MID_GREY = 0.18;
/** Share of samples allowed above full scale when the exposure is raised. */
const HIGHLIGHT_PERCENTILE = 0.995;
const EXPOSURE_MAX_FACTOR = 64;

function medianOfThree(a: number, b: number, c: number): number {
  if (a <= b) {
    if (b <= c) return b;
    return a <= c ? c : a;
  }
  if (a <= c) return a;
  return b <= c ? c : b;
}

/** O(N) 3-way Quickselect for `k`-th smallest value in `values` (matching `Float32Array.sort` ordering with NaNs last). */
function quickselectFloat32(values: Float32Array, k: number): number {
  // Move any NaN entries to the end so numeric comparisons are total, matching Float32Array.prototype.sort.
  let right = values.length - 1;
  for (let i = 0; i <= right; ) {
    const v = values[i];
    if (v !== v) {
      values[i] = values[right];
      values[right] = v;
      right -= 1;
    } else {
      i += 1;
    }
  }
  if (k > right) return Number.NaN;

  let left = 0;
  while (left < right) {
    const mid = (left + right) >>> 1;
    // Median-of-three pivot selection prevents quadratic degeneration on sorted or near-sorted frames.
    const pivot = medianOfThree(values[left], values[mid], values[right]);

    // 3-way Dutch National Flag partition handles large runs of equal values (flat/clipped frames) in linear time.
    let lt = left;
    let i = left;
    let gt = right;
    while (i <= gt) {
      const v = values[i];
      if (v < pivot) {
        values[i] = values[lt];
        values[lt] = v;
        lt += 1;
        i += 1;
      } else if (v > pivot) {
        values[i] = values[gt];
        values[gt] = v;
        gt -= 1;
      } else {
        i += 1;
      }
    }

    if (k < lt) {
      right = lt - 1;
    } else if (k > gt) {
      left = gt + 1;
    } else {
      return pivot;
    }
  }
  return values[k];
}

/**
 * Exposure multiplier for linear samples (1.0 = full scale): brings the scene average to mid-grey,
 * but never so far that more than 0.5% of the samples would clip. Returns 1 for an empty or black scene.
 */
export function exposureScale(samples: Float32Array): number {
  if (samples.length === 0) return 1;
  let sum = 0;
  for (let i = 0; i < samples.length; i += 1) sum += samples[i];
  const mean = sum / samples.length;
  const copy = new Float32Array(samples);
  const highlightIndex = Math.min(copy.length - 1, Math.floor(copy.length * HIGHLIGHT_PERCENTILE));
  const highlight = quickselectFloat32(copy, highlightIndex);
  if (!(mean > 0) || !(highlight > 0)) return 1;
  const scale = Math.min(MID_GREY / mean, 1 / highlight);
  return Math.min(EXPOSURE_MAX_FACTOR, Math.max(1 / EXPOSURE_MAX_FACTOR, scale));
}
