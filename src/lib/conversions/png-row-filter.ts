/**
 * The rows of an 8-bit indexed PNG with a filter chosen for each row by its Shannon entropy: each of the five PNG filters is tried on the
 * row and the one whose bytes have the lowest entropy is written, behind its filter byte. A filter that predicts a pixel from its neighbours
 * leaves small differences where the palette puts similar colours at similar indices (see `png-palette-order.ts`), and the deflater codes
 * small, repeated differences in fewer bits than the indices themselves.
 *
 * The method is the `Entropy` strategy of oxipng 10.2.1 (https://github.com/oxipng/oxipng, tag `v10.2.1`, commit
 * 36f3ef8aac65ecf1761739ea2f2e530281f1312b, files `src/filters/strategies.rs` and `src/filters/mod.rs`), which takes it from LodePNG (Lode
 * Vandevenne, zlib licence): the score of a row is the sum over byte values of `n * log2(n)` (`ilog2i`, the integer approximation oxipng uses),
 * the highest score is the lowest entropy, a tie keeps the earlier filter in the order none, sub, up, average, Paeth, and a row of zeros stays
 * unfiltered. The filter byte is counted in the score, as oxipng counts it. For an 8-bit palette picture the filters work on one byte a pixel.
 *
 * The MIT License (MIT)
 *
 * Copyright (c) 2016 Joshua Holmer
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the
 * "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish,
 * distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to
 * the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
 * MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY
 * CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
 * SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
 */

const FILTER_NONE = 0;
const FILTER_SUB = 1;
const FILTER_UP = 2;
const FILTER_AVERAGE = 3;
const FILTER_PAETH = 4;
const FILTERS = 5;
const BYTE_VALUES = 256;

/** `i * log2(i)` to an integer: the floor of the logarithm times `i`, plus the linear interpolation of the rest (oxipng's `ilog2i`). */
function scoreOf(count: number): number {
  const log = 31 - Math.clz32(count);
  return count * log + ((count - (1 << log)) << 1);
}

function paeth(left: number, up: number, upLeft: number): number {
  const pa = up - upLeft;
  const pb = left - upLeft;
  const toLeft = Math.abs(pa);
  const toUp = Math.abs(pb);
  const toUpLeft = Math.abs(pa + pb);
  if (toLeft <= toUp && toLeft <= toUpLeft) return left;
  return toUp <= toUpLeft ? up : upLeft;
}

/** `indices` (one byte a pixel, row after row) as scanlines of `1 + width` bytes: the filter byte, then the filtered row. */
export function filterRowsByEntropy(indices: Uint8Array, width: number, height: number): Buffer {
  const rowBytes = width + 1;
  const out = Buffer.allocUnsafe(rowBytes * height);
  const histograms = new Uint32Array(FILTERS * BYTE_VALUES);
  const zeros = new Uint8Array(width);
  const candidates = new Uint8Array((FILTERS - 1) * width);
  const scoreTable = new Uint32Array(width + 2);
  for (let count = 1; count <= width + 1; count += 1) {
    scoreTable[count] = scoreOf(count);
  }
  const upOffset = width;
  const avgOffset = 2 * width;
  const paethOffset = 3 * width;
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * width;
    const above = y === 0 ? zeros : indices.subarray(rowStart - width, rowStart);
    const target = y * rowBytes + 1;
    histograms.fill(0);
    let nonZero = 0;
    let left = 0;
    let upLeft = 0;
    for (let x = 0; x < width; x += 1) {
      const value = indices[rowStart + x];
      const up = above[x];
      nonZero |= value;
      const subVal = (value - left) & 0xff;
      const upVal = (value - up) & 0xff;
      const avgVal = (value - ((left + up) >> 1)) & 0xff;
      const paethVal = (value - paeth(left, up, upLeft)) & 0xff;
      candidates[x] = subVal;
      candidates[upOffset + x] = upVal;
      candidates[avgOffset + x] = avgVal;
      candidates[paethOffset + x] = paethVal;
      histograms[value] += 1;
      histograms[BYTE_VALUES + subVal] += 1;
      histograms[2 * BYTE_VALUES + upVal] += 1;
      histograms[3 * BYTE_VALUES + avgVal] += 1;
      histograms[4 * BYTE_VALUES + paethVal] += 1;
      left = value;
      upLeft = up;
    }
    if (nonZero === 0) {
      out.fill(0, target - 1, target + width);
      continue;
    }
    let best = FILTER_NONE;
    let bestScore = -1;
    for (let filter = 0; filter < FILTERS; filter += 1) {
      const histogram = filter * BYTE_VALUES;
      histograms[histogram + filter] += 1;
      let score = 0;
      for (let value = 0; value < BYTE_VALUES; value += 1) {
        const count = histograms[histogram + value];
        if (count !== 0) score += scoreTable[count];
      }
      if (score > bestScore) {
        bestScore = score;
        best = filter;
      }
    }
    out[target - 1] = best;
    if (best === FILTER_NONE) {
      out.set(indices.subarray(rowStart, rowStart + width), target);
    } else {
      const candStart = (best - 1) * width;
      out.set(candidates.subarray(candStart, candStart + width), target);
    }
  }
  return out;
}
