import { CorruptStreamError, DecompressionLimitError } from '../types';
import * as model from './lzma-model';

// Hoisted into module constants: under a CommonJS loader an imported binding is a getter call on every use, which costs
// the decode loop several times its running time.
const ALIGN = model.ALIGN;
const ALIGN_BITS = model.ALIGN_BITS;
const BIT_MODEL_TOTAL_BITS = model.BIT_MODEL_TOTAL_BITS;
const END_POS_MODEL_INDEX = model.END_POS_MODEL_INDEX;
const IS_MATCH = model.IS_MATCH;
const IS_REP = model.IS_REP;
const IS_REP0_LONG = model.IS_REP0_LONG;
const IS_REP_G0 = model.IS_REP_G0;
const IS_REP_G1 = model.IS_REP_G1;
const IS_REP_G2 = model.IS_REP_G2;
const LEN_CHOICE = model.LEN_CHOICE;
const LEN_CHOICE2 = model.LEN_CHOICE2;
const LEN_CODER = model.LEN_CODER;
const LEN_HIGH = model.LEN_HIGH;
const LEN_LOW = model.LEN_LOW;
const LEN_LOW_SYMBOLS = model.LEN_LOW_SYMBOLS;
const LEN_MID = model.LEN_MID;
const LEN_MID_SYMBOLS = model.LEN_MID_SYMBOLS;
const LEN_TO_POS_STATES = model.LEN_TO_POS_STATES;
const LITERAL = model.LITERAL;
const LITERAL_CODER_SIZE = model.LITERAL_CODER_SIZE;
const MATCH_LEN_MIN = model.MATCH_LEN_MIN;
const MOVE_BITS = model.MOVE_BITS;
const POS_SLOT = model.POS_SLOT;
const POS_SLOT_BITS = model.POS_SLOT_BITS;
const POS_SPECIAL = model.POS_SPECIAL;
const PROB_INIT = model.PROB_INIT;
const REP_LEN_CODER = model.REP_LEN_CODER;
const STATE_AFTER_LITERAL = model.STATE_AFTER_LITERAL;
const probabilityCount = model.probabilityCount;

/**
 * LZMA and LZMA2 decoder (LZMA specification by Igor Pavlov; the .xz file format 1.1 for the LZMA2 chunk layer).
 *
 * The whole output lives in one buffer, which doubles as the dictionary, so a match copies from earlier output. LZMA2
 * keeps the probability model, state and repeat distances across chunks unless a chunk's control byte resets them, and
 * keeps the dictionary unless a chunk resets it; this decoder honours every control value, so it reads the streams of
 * real encoders (xz, 7-Zip), not only single-chunk ones.
 *
 * Fail closed: every read of the input, every distance and every length is checked, and the output never grows past the
 * limit the caller gives.
 */

export const LZMA_MIN_DICT_SIZE = 4096;
const LZMA_LC_MAX = 8;
const LZMA_LP_MAX = 4;
const LZMA_PB_MAX = 4;
const LZMA2_LC_LP_MAX = 4;
/** The range coder renormalises when the top byte of `range` is empty (range < 2^24). */
const TOP_BITS = 24;
/**
 * `code` is held as int32 with its top bit flipped, so a signed compare orders it like the unsigned code, and every
 * range coder register stays an int32 in compiled code (a uint32 above 2^31 would be a boxed double).
 */
const CODE_BIAS = -0x80000000;
const RANGE_FULL = -1;
/** A match this long and not overlapping its source is copied as one block; shorter ones cost less as a byte loop than as a call. */
const MATCH_BLOCK_COPY_MIN = 16;
const RC_INIT_BYTES = 5;

const MAX_UINT32 = 0xffffffff;
/** The end marker's distance 0xFFFFFFFF, as the int32 pattern the decoder builds distances in. */
const END_MARKER_DISTANCE_BITS = -1;

function corrupt(detail: string): CorruptStreamError {
  return new CorruptStreamError(`Corrupt LZMA data: ${detail}`);
}

/** The lc / lp / pb packed into one properties byte (LZMA specification, "Header"). */
export interface LzmaProperties {
  lc: number;
  lp: number;
  pb: number;
}

export function parseLzmaPropertiesByte(byte: number): LzmaProperties {
  if (byte >= 9 * 5 * 5) throw corrupt(`invalid properties byte 0x${byte.toString(16)}`);
  const lc = byte % 9;
  const rest = Math.floor(byte / 9);
  const lp = rest % 5;
  const pb = Math.floor(rest / 5);
  if (lc > LZMA_LC_MAX || lp > LZMA_LP_MAX || pb > LZMA_PB_MAX) throw corrupt(`invalid properties byte 0x${byte.toString(16)}`);
  return { lc, lp, pb };
}

const MATCH_STEP_HEADROOM = 273;

/** Decoder state that outlives one LZMA2 chunk. */
export class LzmaDecoder {
  private lc = 0;
  private lp = 0;
  private pb = 0;
  private probs = new Uint16Array(0);
  private state = 0;
  private rep0 = 0;
  private rep1 = 0;
  private rep2 = 0;
  private rep3 = 0;
  /** Output position of the last dictionary reset: matches may not reach before it. */
  dictStart = 0;
  private out: Uint8Array;
  outPos = 0;
  private readonly outLimit: number;
  private rcSrc: Uint8Array = new Uint8Array(0);
  private rcInPos = 0;
  private rcEnd = 0;
  private rcRange = RANGE_FULL;
  private rcCode = 0;

  constructor(outCapacity: number, outLimit: number) {
    this.out = new Uint8Array(outCapacity);
    this.outLimit = outLimit;
  }

  private normalizeRc(): void {
    if (this.rcRange >>> TOP_BITS === 0) {
      if (this.rcInPos >= this.rcEnd) throw corrupt('input ends inside a range coder symbol');
      this.rcRange <<= 8;
      this.rcCode = ((this.rcCode << 8) | this.rcSrc[this.rcInPos++]) ^ CODE_BIAS;
    }
  }

  private decodeBit(index: number): number {
    const probs = this.probs;
    const prob = probs[index];
    const bound = Math.imul(this.rcRange >>> BIT_MODEL_TOTAL_BITS, prob);
    if (this.rcCode < (bound ^ CODE_BIAS)) {
      this.rcRange = bound;
      probs[index] = prob + (((1 << BIT_MODEL_TOTAL_BITS) - prob) >>> MOVE_BITS);
      this.normalizeRc();
      return 0;
    }
    this.rcRange = (this.rcRange - bound) | 0;
    this.rcCode = (this.rcCode - bound) | 0;
    probs[index] = prob - (prob >>> MOVE_BITS);
    this.normalizeRc();
    return 1;
  }

  private decodeBitTree(base: number, bits: number): number {
    let m = 1;
    for (let i = 0; i < bits; i++) {
      m = (m << 1) | this.decodeBit(base + m);
    }
    return m - (1 << bits);
  }

  private decodeReverseBitTree(base: number, bits: number): number {
    let m = 1;
    let symbol = 0;
    for (let i = 0; i < bits; i++) {
      const bit = this.decodeBit(base + m);
      m = (m << 1) | bit;
      symbol |= bit << i;
    }
    return symbol;
  }

  private decodeDirectBits(count: number): number {
    let result = 0;
    for (let i = count; i > 0; i--) {
      this.rcRange >>>= 1;
      result <<= 1;
      if (this.rcCode >= (this.rcRange ^ CODE_BIAS)) {
        this.rcCode = (this.rcCode - this.rcRange) | 0;
        result |= 1;
      }
      this.normalizeRc();
    }
    return result;
  }

  private decodeLiteral(out: Uint8Array, outPos: number, lpMask: number): number {
    const prevByte = outPos > this.dictStart ? out[outPos - 1] : 0;
    const litBase = LITERAL + LITERAL_CODER_SIZE * ((((outPos - this.dictStart) & lpMask) << this.lc) + (prevByte >>> (8 - this.lc)));
    let symbol = 1;
    if (this.state >= 7) {
      let matchByte = out[outPos - this.rep0 - 1];
      let offs = 0x100;
      while (symbol < 0x100) {
        matchByte <<= 1;
        const matchBit = matchByte & offs;
        const bit = this.decodeBit(litBase + offs + matchBit + symbol);
        symbol = (symbol << 1) | bit;
        offs &= bit === 0 ? ~matchBit : matchBit;
      }
    } else {
      while (symbol < 0x100) {
        symbol = (symbol << 1) | this.decodeBit(litBase + symbol);
      }
    }
    return symbol & 0xff;
  }

  private decodeLength(lenBase: number, posState: number): number {
    if (this.decodeBit(lenBase + LEN_CHOICE) === 0) {
      return this.decodeBitTree(lenBase + LEN_LOW + (posState << 3), 3) + MATCH_LEN_MIN;
    }
    if (this.decodeBit(lenBase + LEN_CHOICE2) === 0) {
      return this.decodeBitTree(lenBase + LEN_MID + (posState << 3), 3) + LEN_LOW_SYMBOLS + MATCH_LEN_MIN;
    }
    return this.decodeBitTree(lenBase + LEN_HIGH, 8) + LEN_LOW_SYMBOLS + LEN_MID_SYMBOLS + MATCH_LEN_MIN;
  }

  private decodeDistance(len: number): number {
    const lenState = len - MATCH_LEN_MIN < LEN_TO_POS_STATES ? len - MATCH_LEN_MIN : LEN_TO_POS_STATES - 1;
    const slot = this.decodeBitTree(POS_SLOT + (lenState << POS_SLOT_BITS), POS_SLOT_BITS);
    if (slot < 4) return slot;
    const footerBits = (slot >>> 1) - 1;
    let distance = (2 | (slot & 1)) << footerBits;
    if (slot < END_POS_MODEL_INDEX) {
      distance |= this.decodeReverseBitTree(POS_SPECIAL + distance - slot - 1, footerBits);
      return distance >>> 0;
    }
    distance |= this.decodeDirectBits(footerBits - ALIGN_BITS) << ALIGN_BITS;
    distance |= this.decodeReverseBitTree(ALIGN, ALIGN_BITS);
    return distance;
  }

  /** Selects a repeat distance; returns true if a 1-byte short repeat was emitted. */
  private decodeRepDistance(out: Uint8Array, outPos: number, posState: number): boolean {
    if (outPos === this.dictStart) throw corrupt('a repeated match before any data');
    if (this.decodeBit(IS_REP_G0 + this.state) === 0) {
      if (this.decodeBit(IS_REP0_LONG + (this.state << 4) + posState) === 0) {
        if (this.rep0 >= outPos - this.dictStart) throw corrupt('a repeat distance reaches before the dictionary');
        out[outPos] = out[outPos - this.rep0 - 1];
        this.state = this.state < 7 ? 9 : 11;
        return true;
      }
      return false;
    }
    let distance: number;
    if (this.decodeBit(IS_REP_G1 + this.state) === 0) {
      distance = this.rep1;
    } else {
      if (this.decodeBit(IS_REP_G2 + this.state) === 0) {
        distance = this.rep2;
      } else {
        distance = this.rep3;
        this.rep3 = this.rep2;
      }
      this.rep2 = this.rep1;
    }
    this.rep1 = this.rep0;
    this.rep0 = distance;
    return false;
  }

  /** The decoded bytes so far. */
  get output(): Uint8Array {
    return this.out.subarray(0, this.outPos);
  }

  setProperties(props: LzmaProperties): void {
    this.lc = props.lc;
    this.lp = props.lp;
    this.pb = props.pb;
    const size = probabilityCount(props.lc, props.lp);
    if (this.probs.length !== size) this.probs = new Uint16Array(size);
  }

  /** Resets the probability model, the state and the repeat distances (an LZMA2 state reset). */
  resetState(): void {
    this.probs.fill(PROB_INIT);
    this.state = 0;
    this.rep0 = this.rep1 = this.rep2 = this.rep3 = 0;
  }

  resetDictionary(): void {
    this.dictStart = this.outPos;
  }

  /** Appends bytes that bypass the model (an LZMA2 uncompressed chunk). */
  appendRaw(src: Uint8Array, start: number, length: number): void {
    this.ensure(length);
    this.out.set(src.subarray(start, start + length), this.outPos);
    this.outPos += length;
  }

  private ensure(extra: number, capLimit = this.outLimit): void {
    const needed = this.outPos + extra;
    if (needed > this.outLimit) throw new DecompressionLimitError(`Archive bomb detected: LZMA output exceeds the limit of ${this.outLimit} bytes`);
    if (needed <= this.out.length) return;
    const grown = new Uint8Array(Math.min(this.outLimit, Math.max(needed, Math.min(capLimit, Math.max(this.out.length * 2, 65536)))));
    grown.set(this.out.subarray(0, this.outPos));
    this.out = grown;
  }

  private assertProduceWithinLimit(produce: number): void {
    if (this.outPos + produce > this.outLimit) {
      throw new DecompressionLimitError(`Archive bomb detected: LZMA output exceeds the limit of ${this.outLimit} bytes`);
    }
  }

  private growDecodeOutput(outPos: number, effectiveCap: number): Uint8Array {
    this.outPos = outPos;
    this.ensure(Math.min(MATCH_STEP_HEADROOM, effectiveCap - outPos), effectiveCap);
    return this.out;
  }

  private copyMatch(out: Uint8Array, outPos: number, rep0: number, len: number): number {
    const from = outPos - rep0 - 1;
    if (len >= MATCH_BLOCK_COPY_MIN && rep0 + 1 >= len) {
      out.copyWithin(outPos, from, from + len);
      return outPos + len;
    }
    for (let k = 0; k < len; k++) out[outPos + k] = out[from + k];
    return outPos + len;
  }

  /**
   * Decodes one range-coded run from src[start..end) until `produce` more bytes are written (or, for `allowEndMarker`,
   * until an end marker). Returns the offset of the first input byte not consumed.
   */
  decode(src: Uint8Array, start: number, end: number, produce: number, allowEndMarker: boolean): number {
    if (end - start < RC_INIT_BYTES) throw corrupt('truncated range coder header');
    if (src[start] !== 0) throw corrupt('range coder header must start with a zero byte');
    this.assertProduceWithinLimit(produce);
    let inPos = start + 1;
    this.rcSrc = src;
    this.rcCode = ((src[inPos] << 24) | (src[inPos + 1] << 16) | (src[inPos + 2] << 8) | src[inPos + 3]) ^ CODE_BIAS;
    this.rcInPos = inPos + 4;
    this.rcEnd = end;
    this.rcRange = RANGE_FULL;

    let out = this.out;
    const lpMask = (1 << this.lp) - 1;
    const pbMask = (1 << this.pb) - 1;
    const dictStart = this.dictStart;
    let outPos = this.outPos;
    const target = outPos + produce;
    const effectiveCap = Math.min(this.outLimit, target);
    let safeLimit = out.length >= effectiveCap ? target : Math.max(0, out.length - MATCH_STEP_HEADROOM);

    while (outPos < target) {
      if (outPos >= safeLimit) {
        out = this.growDecodeOutput(outPos, effectiveCap);
        safeLimit = out.length >= effectiveCap ? target : Math.max(0, out.length - MATCH_STEP_HEADROOM);
      }
      const posState = (outPos - dictStart) & pbMask;
      if (this.decodeBit(IS_MATCH + (this.state << 4) + posState) === 0) {
        out[outPos] = this.decodeLiteral(out, outPos, lpMask);
        outPos++;
        this.state = STATE_AFTER_LITERAL[this.state];
        continue;
      }

      let lenBase: number;
      if (this.decodeBit(IS_REP + this.state) === 0) {
        this.rep3 = this.rep2;
        this.rep2 = this.rep1;
        this.rep1 = this.rep0;
        this.state = this.state < 7 ? 7 : 10;
        lenBase = LEN_CODER;
      } else {
        if (this.decodeRepDistance(out, outPos, posState)) {
          outPos++;
          continue;
        }
        this.state = this.state < 7 ? 8 : 11;
        lenBase = REP_LEN_CODER;
      }

      const len = this.decodeLength(lenBase, posState);
      if (lenBase === LEN_CODER) {
        const distance = this.decodeDistance(len);
        if (distance === END_MARKER_DISTANCE_BITS) {
          if (!allowEndMarker) throw corrupt('unexpected end marker');
          break;
        }
        this.rep0 = distance >>> 0;
      }

      if (this.rep0 >= outPos - dictStart) throw corrupt('a distance reaches before the start of the dictionary');
      if (len > target - outPos) throw corrupt('a match runs past the end of the chunk');
      outPos = this.copyMatch(out, outPos, this.rep0, len);
    }

    inPos = this.rcInPos;
    this.rcSrc = new Uint8Array(0);
    if (inPos > end) throw corrupt('input overrun');
    this.outPos = outPos;
    return inPos;
  }
}

/** Decoded size of an LZMA2 dictionary property byte (xz format, section 5.3.1), or an error for an invalid byte. */
export function lzma2DictionarySize(propByte: number): number {
  if (propByte > 40) throw corrupt(`invalid LZMA2 dictionary size byte ${propByte}`);
  if (propByte === 40) return MAX_UINT32;
  return (2 | (propByte & 1)) * 2 ** ((propByte >>> 1) + 11);
}

/** Smallest LZMA2 dictionary property byte whose size is at least `dictSize`. */
export function lzma2DictionaryByte(dictSize: number): number {
  for (let byte = 0; byte < 40; byte++) {
    if (lzma2DictionarySize(byte) >= dictSize) return byte;
  }
  return 40;
}

/**
 * Decodes a raw LZMA stream (the 7z / .lzma coder payload without a header) of known size.
 * `props` is the 5-byte coder property block: the lc/lp/pb byte, then the dictionary size.
 */
export function decodeLzma(input: Uint8Array, props: Uint8Array, unpackSize: number, maxOutput: number): Uint8Array {
  if (props.length < 5) throw corrupt('the properties header needs 5 bytes');
  if (unpackSize > maxOutput) throw new DecompressionLimitError(`Archive bomb detected: unpack size (${unpackSize}) exceeds limit of ${maxOutput} bytes`);
  const initialCapacity = Math.min(unpackSize, Math.max(65536, input.length * 4), 1048576);
  const decoder = new LzmaDecoder(initialCapacity, maxOutput);
  decoder.setProperties(parseLzmaPropertiesByte(props[0]));
  decoder.resetState();
  decoder.decode(input, 0, input.length, unpackSize, true);
  if (decoder.outPos !== unpackSize) throw corrupt(`the stream ends after ${decoder.outPos} of ${unpackSize} bytes`);
  return decoder.output;
}

const LZMA2_CONTROL_END = 0x00;
const LZMA2_CONTROL_UNCOMPRESSED_RESET = 0x01;
const LZMA2_CONTROL_UNCOMPRESSED = 0x02;
const LZMA2_CONTROL_LZMA = 0x80;
const LZMA2_MODE_SHIFT = 5;
const LZMA2_MODE_MASK = 3;
const LZMA2_UNPACK_HIGH_MASK = 0x1f;

/**
 * Decodes an LZMA2 stream. `expectedSize` (when the container states it) sizes the output buffer up front; the output
 * never exceeds `maxOutput`. A stream that ends without its end byte but whose chunks fill `expectedSize` is accepted
 * (7z writes sizes, not end markers, for LZMA2 in some producers); anything truncated is an error.
 */
export function decodeLzma2(input: Uint8Array, maxOutput: number, expectedSize?: number): Uint8Array {
  return decodeLzma2At(input, 0, maxOutput, expectedSize).output;
}

/**
 * `decodeLzma2` for a stream that starts at `start` inside a larger buffer (an xz block); also returns the offset after
 * the stream's end byte, which a container needs when the block does not state its compressed size.
 */
export function decodeLzma2At(
  input: Uint8Array,
  start: number,
  maxOutput: number,
  expectedSize?: number
): { output: Uint8Array; end: number } {
  if (expectedSize !== undefined && expectedSize > maxOutput) {
    throw new DecompressionLimitError(`Archive bomb detected: LZMA2 output (${expectedSize}) exceeds limit of ${maxOutput} bytes`);
  }
  const compressedLen = Math.max(0, input.length - start);
  const estimate = expectedSize !== undefined ? expectedSize : compressedLen * 4;
  const initial = Math.min(estimate, Math.max(65536, compressedLen * 4), 1048576);
  const decoder = new LzmaDecoder(Math.max(initial, 0), maxOutput);
  let pos = start;
  let needDictionaryReset = true;
  let needProperties = true;
  let sawEnd = false;
  while (pos < input.length) {
    const control = input[pos++];
    if (control === LZMA2_CONTROL_END) {
      sawEnd = true;
      break;
    }
    if (control === LZMA2_CONTROL_UNCOMPRESSED_RESET || control === LZMA2_CONTROL_UNCOMPRESSED) {
      if (pos + 2 > input.length) throw corrupt('truncated LZMA2 chunk header');
      const size = ((input[pos] << 8) | input[pos + 1]) + 1;
      pos += 2;
      if (control === LZMA2_CONTROL_UNCOMPRESSED_RESET) {
        decoder.resetDictionary();
        needDictionaryReset = false;
        needProperties = true;
      } else if (needDictionaryReset) {
        throw corrupt('the first LZMA2 chunk must reset the dictionary');
      }
      if (pos + size > input.length) throw corrupt('truncated LZMA2 uncompressed chunk');
      decoder.appendRaw(input, pos, size);
      pos += size;
      continue;
    }
    if (control < LZMA2_CONTROL_LZMA) throw corrupt(`invalid LZMA2 control byte 0x${control.toString(16)}`);
    if (pos + 4 > input.length) throw corrupt('truncated LZMA2 chunk header');
    const unpackSize = (((control & LZMA2_UNPACK_HIGH_MASK) << 16) | (input[pos] << 8) | input[pos + 1]) + 1;
    const packSize = ((input[pos + 2] << 8) | input[pos + 3]) + 1;
    pos += 4;
    const mode = (control >>> LZMA2_MODE_SHIFT) & LZMA2_MODE_MASK;
    if (mode === 3) {
      decoder.resetDictionary();
      needDictionaryReset = false;
    } else if (needDictionaryReset) {
      throw corrupt('the first LZMA2 chunk must reset the dictionary');
    }
    if (mode >= 2) {
      if (pos >= input.length) throw corrupt('truncated LZMA2 properties');
      const props = parseLzmaPropertiesByte(input[pos++]);
      if (props.lc + props.lp > LZMA2_LC_LP_MAX) throw corrupt('LZMA2 requires lc + lp <= 4');
      decoder.setProperties(props);
      needProperties = false;
    } else if (needProperties) {
      throw corrupt('an LZMA2 chunk without properties follows a dictionary reset');
    }
    if (mode >= 1) decoder.resetState();
    if (pos + packSize > input.length) throw corrupt('truncated LZMA2 chunk');
    const consumedTo = decoder.decode(input, pos, pos + packSize, unpackSize, false);
    if (consumedTo !== pos + packSize) throw corrupt('an LZMA2 chunk did not use its whole compressed size');
    pos += packSize;
  }
  if (!sawEnd && (expectedSize === undefined || decoder.outPos !== expectedSize)) throw corrupt('the LZMA2 stream ends without its end marker');
  if (expectedSize !== undefined && decoder.outPos !== expectedSize) throw corrupt(`the stream holds ${decoder.outPos} bytes, not the ${expectedSize} stated`);
  return { output: decoder.output, end: pos };
}
