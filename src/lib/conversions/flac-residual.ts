/**
 * FLAC bit writer and partitioned Rice residual coder (RFC 9639).
 */

export const MAX_PARTITION_ORDER = 8;
export const PARTITION_SCRATCH_ENTRIES = 2 << MAX_PARTITION_ORDER;

export const RICE_PARAM_BITS = 4;
export const RICE2_PARAM_BITS = 5;
export const RICE_ESCAPE_CODE = 15;
export const RICE2_ESCAPE_CODE = 31;
export const RICE_MAX_PARAM = 14;
export const RICE2_MAX_PARAM = 30;
export const ESCAPE_WIDTH_BITS = 5;
export const ESCAPE_MAX_WIDTH = 31;
/** Marks an escaped partition in ResidualCoding.params. */
export const ESCAPE_MARK = 255;
export const RESIDUAL_HEADER_BITS = 6;
export const SUBFRAME_HEADER_BITS = 8;
/** Residuals are folded into uint32; keeping them below 2^30 keeps every sum exact. */
export const MAX_RESIDUAL_MAGNITUDE = 2 ** 30;
/** Blocks this short pick their fixed order by trying each order directly. */

// ============================================================================
// 4. Bit writer: one fixed allocation, 32-bit accumulator
// ============================================================================

const ACCUMULATOR_SAFE_BITS = 24;
const BYTE_BITS = 8;
const HALF_WORD_BITS = 16;
const HALF_WORD_MASK = 0xffff;

/**
 * MSB-first bit writer over one fixed-capacity buffer. Pending bits live in a 32-bit
 * accumulator that never holds more than 7 unflushed bits between writes, so a write of up
 * to 24 bits stays within 31 bits. Writes past the capacity are dropped and detected by
 * `bytePosition` exceeding `capacity`; callers size the buffer from a proven worst case.
 */
export class FlacBitWriter {
  readonly bytes: Uint8Array;
  readonly capacity: number;
  private pos = 0;
  private acc = 0;
  private accBits = 0;

  constructor(capacity: number) {
    this.capacity = capacity;
    this.bytes = new Uint8Array(capacity);
  }

  reset(): void {
    this.pos = 0;
    this.acc = 0;
    this.accBits = 0;
  }

  get bytePosition(): number {
    return this.pos;
  }

  private writeSmall(value: number, count: number): void {
    this.acc = (this.acc << count) | value;
    this.accBits += count;
    while (this.accBits >= BYTE_BITS) {
      this.accBits -= BYTE_BITS;
      this.bytes[this.pos++] = (this.acc >>> this.accBits) & 0xff;
    }
  }

  /** Writes the low `count` bits (0-32) of the unsigned `value`. */
  writeBits(value: number, count: number): void {
    if (count === 0) return;
    if (count > ACCUMULATOR_SAFE_BITS) {
      this.writeSmall(value >>> HALF_WORD_BITS, count - HALF_WORD_BITS);
      this.writeSmall(value & HALF_WORD_MASK, HALF_WORD_BITS);
    } else {
      this.writeSmall(value, count);
    }
  }

  /** Writes `value` as a `count`-bit two's complement integer (1-31 bits). */
  writeSigned(value: number, count: number): void {
    this.writeBits(value & (2 ** count - 1), count);
  }

  /** Pads the final partial byte with zero bits. */
  alignToByte(): void {
    if (this.accBits > 0) {
      this.bytes[this.pos++] = (this.acc << (BYTE_BITS - this.accBits)) & 0xff;
      this.accBits = 0;
    }
  }

  /** Rice codes `folded[start, end)` with parameter k: q zeros, a one, then k remainder bits. */
  writeRice(folded: Uint32Array, start: number, end: number, k: number): void {
    const bytes = this.bytes;
    const remainderMask = (1 << k) - 1;
    const marker = 1 << k;
    let acc = this.acc;
    let accBits = this.accBits;
    let pos = this.pos;
    for (let i = start; i < end; i++) {
      const u = folded[i];
      const total = (u >>> k) + 1 + k;
      if (total <= ACCUMULATOR_SAFE_BITS) {
        // q zeros, the terminating one and k remainder bits are one (k+1)-bit value in `total` bits.
        acc = (acc << total) | marker | (u & remainderMask);
        accBits += total;
        while (accBits >= BYTE_BITS) {
          accBits -= BYTE_BITS;
          bytes[pos++] = (acc >>> accBits) & 0xff;
        }
      } else {
        this.acc = acc;
        this.accBits = accBits;
        this.pos = pos;
        this.writeLongRice(u, k);
        acc = this.acc;
        accBits = this.accBits;
        pos = this.pos;
      }
    }
    this.acc = acc;
    this.accBits = accBits;
    this.pos = pos;
  }

  private writeLongRice(u: number, k: number): void {
    let zeros = u >>> k;
    while (zeros > ACCUMULATOR_SAFE_BITS) {
      this.writeSmall(0, ACCUMULATOR_SAFE_BITS);
      zeros -= ACCUMULATOR_SAFE_BITS;
    }
    if (zeros > 0) this.writeSmall(0, zeros);
    this.writeSmall(1, 1);
    this.writeBits(u & ((1 << k) - 1), k);
  }
}

// ============================================================================
// 5. Partitioned Rice residual coding (RFC 9639 section 9.2.7)
// ============================================================================

export class ResidualCoding {
  /** 0 = Rice (4-bit parameters), 1 = Rice2 (5-bit parameters). */
  method = 0;
  partitionOrder = 0;
  /** Per partition: Rice parameter, or ESCAPE_MARK. */
  readonly params = new Uint8Array(1 << MAX_PARTITION_ORDER);
  /** Per escaped partition: raw residual bit width. */
  readonly escapeWidths = new Uint8Array(1 << MAX_PARTITION_ORDER);
  /** Total residual bits: method, partition order, parameters and payload. */
  bits = 0;
}

// Scratch for codeResidual; encoding is synchronous and non-reentrant.
const partitionSums = new Float64Array(PARTITION_SCRATCH_ENTRIES);
const partitionMaxima = new Float64Array(PARTITION_SCRATCH_ENTRIES);
/** Out-parameter of riceEstimate and refineRiceParameter. */
let chosenRiceParameter = 0;

/** 2^-k for k = 0..30, so estimates multiply instead of divide. */
const INVERSE_POWERS_OF_TWO = new Float64Array(RICE2_MAX_PARAM + 1);
for (let k = 0; k <= RICE2_MAX_PARAM; k++) INVERSE_POWERS_OF_TWO[k] = 2 ** -k;

/** Bit width of the largest folded value, i.e. the signed width that holds every residual. */
function escapeWidth(maxFolded: number): number {
  return maxFolded === 0 ? 0 : 32 - Math.clz32(maxFolded);
}

/**
 * Estimated payload bits (no parameter field) of Rice coding `count` folded values whose sum
 * is `sum`: each value costs k+1 bits plus its quotient, which averages sum/2^k - count/2.
 * Leaves the best parameter in chosenRiceParameter.
 */
function riceEstimate(sum: number, count: number): number {
  if (sum <= 0) {
    chosenRiceParameter = 0;
    return count;
  }
  const mean = sum / count;
  const centre = mean < 1 ? 0 : 31 - Math.clz32(mean);
  const low = centre > 0 ? centre - 1 : 0;
  const high = Math.min(RICE2_MAX_PARAM, centre + 1);
  let bestBits = Number.POSITIVE_INFINITY;
  let bestK = 0;
  const halfCount = count / 2;
  for (let k = low; k <= high; k++) {
    const quotients = Math.max(0, sum * INVERSE_POWERS_OF_TWO[k] - halfCount);
    const bits = count * (k + 1) + quotients;
    if (bits < bestBits) {
      bestBits = bits;
      bestK = k;
    }
  }
  chosenRiceParameter = bestK;
  return bestBits;
}

/** Exact quotient-plus-parameter cost of Rice coding folded[start, end) with parameter k. */
function exactRiceBits(folded: Uint32Array, start: number, end: number, k: number): number {
  let quotients = 0;
  for (let i = start; i < end; i++) quotients += folded[i] >>> k;
  return (end - start) * (k + 1) + quotients;
}

/**
 * Exact payload bits of the best Rice parameter for folded[start, end): counts quotients for
 * the estimate and its neighbours in one pass, then walks outward while the cost still falls.
 * Leaves the parameter in chosenRiceParameter.
 */
function refineRiceParameter(folded: Uint32Array, start: number, end: number, estimate: number): number {
  const count = end - start;
  let low = estimate > 0 ? estimate - 1 : 0;
  if (low + 2 > RICE2_MAX_PARAM) low = RICE2_MAX_PARAM - 2;
  const mid = low + 1;
  const high = low + 2;
  let q0 = 0;
  let q1 = 0;
  let q2 = 0;
  for (let i = start; i < end; i++) {
    const u = folded[i];
    q0 += u >>> low;
    q1 += u >>> mid;
    q2 += u >>> high;
  }
  let bestK = low;
  let bestBits = count * (low + 1) + q0;
  const midBits = count * (mid + 1) + q1;
  const highBits = count * (high + 1) + q2;
  if (midBits < bestBits) {
    bestBits = midBits;
    bestK = mid;
  }
  if (highBits < bestBits) {
    bestBits = highBits;
    bestK = high;
  }
  // The cost is convex in k up to rounding, so an optimum on an edge may continue past it.
  let step = 0;
  if (bestK === high) step = 1;
  else if (bestK === low && low > 0) step = -1;
  while (step !== 0) {
    const next = bestK + step;
    if (next < 0 || next > RICE2_MAX_PARAM) break;
    const bits = exactRiceBits(folded, start, end, next);
    if (bits >= bestBits) break;
    bestBits = bits;
    bestK = next;
  }
  chosenRiceParameter = bestK;
  return bestBits;
}

/**
 * Chooses a parameter (or an escape) for every partition of one partition order from the
 * per-partition sums and maxima in the scratch tree, and totals the residual bits. With
 * `exact` the parameters are counted against the data; otherwise the estimate is used.
 */
function materializePartitions(
  folded: Uint32Array,
  blockSize: number,
  order: number,
  partitionOrder: number,
  coding: ResidualCoding,
  exact: boolean
): number {
  const parts = 1 << partitionOrder;
  const size = blockSize >> partitionOrder;
  let payloadBits = 0;
  let maxParam = 0;
  let index = 0;
  for (let p = 0; p < parts; p++) {
    const count = p === 0 ? size - order : size;
    const end = index + count;
    let riceBits = riceEstimate(partitionSums[parts + p], count);
    let k = chosenRiceParameter;
    if (exact) {
      riceBits = refineRiceParameter(folded, index, end, k);
      k = chosenRiceParameter;
    } else {
      riceBits = Math.ceil(riceBits);
    }
    const width = escapeWidth(partitionMaxima[parts + p]);
    const escapeBits = ESCAPE_WIDTH_BITS + count * width;
    if (width <= ESCAPE_MAX_WIDTH && escapeBits < riceBits) {
      coding.params[p] = ESCAPE_MARK;
      coding.escapeWidths[p] = width;
      payloadBits += escapeBits;
    } else {
      coding.params[p] = k;
      payloadBits += riceBits;
      if (k > maxParam) maxParam = k;
    }
    index = end;
  }
  coding.method = maxParam > RICE_MAX_PARAM ? 1 : 0;
  coding.partitionOrder = partitionOrder;
  const paramBits = coding.method === 0 ? RICE_PARAM_BITS : RICE2_PARAM_BITS;
  coding.bits = RESIDUAL_HEADER_BITS + parts * paramBits + payloadBits;
  return coding.bits;
}

/**
 * Folds `residual[0, n - order)` into `folded`, searches partition orders 0-8 on estimated
 * costs and picks estimated parameters (or escapes) for the winning order. Returns the
 * estimated residual bits; refineResidual makes them exact once a candidate has won.
 */
export function codeResidual(
  residual: Int32Array,
  folded: Uint32Array,
  blockSize: number,
  order: number,
  coding: ResidualCoding
): number {
  let maxPo = 0;
  while (
    maxPo < MAX_PARTITION_ORDER &&
    blockSize % (2 << maxPo) === 0 &&
    blockSize >> (maxPo + 1) > order
  ) {
    maxPo++;
  }

  // Finest level: fold and gather the sum and maximum of each partition.
  const finestParts = 1 << maxPo;
  const finestSize = blockSize >> maxPo;
  let index = 0;
  for (let p = 0; p < finestParts; p++) {
    const length = p === 0 ? finestSize - order : finestSize;
    let sum = 0;
    let max = 0;
    for (let j = 0; j < length; j++) {
      const e = residual[index];
      const u = ((e << 1) ^ (e >> 31)) >>> 0;
      folded[index++] = u;
      sum += u;
      if (u > max) max = u;
    }
    partitionSums[finestParts + p] = sum;
    partitionMaxima[finestParts + p] = max;
  }
  for (let level = maxPo - 1; level >= 0; level--) {
    const parts = 1 << level;
    for (let p = 0; p < parts; p++) {
      const a = (parts << 1) + 2 * p;
      partitionSums[parts + p] = partitionSums[a] + partitionSums[a + 1];
      partitionMaxima[parts + p] = Math.max(partitionMaxima[a], partitionMaxima[a + 1]);
    }
  }

  // Cheapest partition order by estimated bits.
  let bestPo = 0;
  let bestCost = Number.POSITIVE_INFINITY;
  for (let po = 0; po <= maxPo; po++) {
    const parts = 1 << po;
    const size = blockSize >> po;
    let cost = 0;
    for (let p = 0; p < parts; p++) {
      const count = p === 0 ? size - order : size;
      const rice = riceEstimate(partitionSums[parts + p], count);
      const escape = ESCAPE_WIDTH_BITS + count * escapeWidth(partitionMaxima[parts + p]);
      cost += RICE_PARAM_BITS + (rice < escape ? rice : escape);
    }
    if (cost < bestCost) {
      bestCost = cost;
      bestPo = po;
    }
  }
  return materializePartitions(folded, blockSize, order, bestPo, coding, false);
}

/**
 * Makes the parameters of an already folded residual exact (nearest-neighbour search on real
 * quotient counts, escape where raw width is cheaper) at its chosen partition order.
 * Returns the exact residual bits.
 */
export function refineResidual(folded: Uint32Array, blockSize: number, order: number, coding: ResidualCoding): number {
  const partitionOrder = coding.partitionOrder;
  const parts = 1 << partitionOrder;
  const size = blockSize >> partitionOrder;
  let index = 0;
  for (let p = 0; p < parts; p++) {
    const length = p === 0 ? size - order : size;
    let sum = 0;
    let max = 0;
    for (let j = 0; j < length; j++) {
      const u = folded[index++];
      sum += u;
      if (u > max) max = u;
    }
    partitionSums[parts + p] = sum;
    partitionMaxima[parts + p] = max;
  }
  return materializePartitions(folded, blockSize, order, partitionOrder, coding, true);
}

export function writeResidual(
  writer: FlacBitWriter,
  residual: Int32Array,
  folded: Uint32Array,
  blockSize: number,
  order: number,
  coding: ResidualCoding
): void {
  writer.writeBits(coding.method, 2);
  writer.writeBits(coding.partitionOrder, 4);
  const paramBits = coding.method === 0 ? RICE_PARAM_BITS : RICE2_PARAM_BITS;
  const escapeCode = coding.method === 0 ? RICE_ESCAPE_CODE : RICE2_ESCAPE_CODE;
  const parts = 1 << coding.partitionOrder;
  const size = blockSize >> coding.partitionOrder;
  let index = 0;
  for (let p = 0; p < parts; p++) {
    const end = index + (p === 0 ? size - order : size);
    const param = coding.params[p];
    if (param === ESCAPE_MARK) {
      const width = coding.escapeWidths[p];
      writer.writeBits(escapeCode, paramBits);
      writer.writeBits(width, ESCAPE_WIDTH_BITS);
      if (width > 0) {
        for (let i = index; i < end; i++) writer.writeSigned(residual[i], width);
      }
    } else {
      writer.writeBits(param, paramBits);
      writer.writeRice(folded, index, end, param);
    }
    index = end;
  }
}
