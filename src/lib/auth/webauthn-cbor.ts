/**
 * Bounded RFC 8949 CBOR decoder for WebAuthn attestation objects and COSE_Key structures.
 *
 * Clean-room implementation against RFC 8949 (CBOR) with strict fail-closed caps:
 * - Maximum buffer size: `MAX_CBOR_BYTES` (16 KiB)
 * - Maximum nesting depth: `MAX_CBOR_DEPTH` (8)
 * - Maximum total decoded items: `MAX_CBOR_ITEMS` (128)
 * - Rejects indefinite-length items (additional info 31), reserved additional info (28-30),
 *   duplicate map keys, non-integer/unsafe lengths, and truncated streams.
 */

export const MAX_CBOR_BYTES = 16 * 1024;
export const MAX_CBOR_DEPTH = 8;
export const MAX_CBOR_ITEMS = 128;

export type CborMapKey = number | string;
export type CborValue =
  | number
  | boolean
  | null
  | string
  | Uint8Array
  | CborValue[]
  | Map<CborMapKey, CborValue>;

export class CborDecodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CborDecodeError';
  }
}

interface DecodeState {
  readonly bytes: Uint8Array;
  offset: number;
  items: number;
}

const textDecoder = new TextDecoder('utf-8', { fatal: true });

function readUint(state: DecodeState, additionalInfo: number): number {
  if (additionalInfo < 24) {
    return additionalInfo;
  }
  if (additionalInfo === 24) {
    if (state.offset + 1 > state.bytes.length) {
      throw new CborDecodeError('CBOR truncated 1-byte argument');
    }
    const value = state.bytes[state.offset]!;
    state.offset += 1;
    return value;
  }
  if (additionalInfo === 25) {
    if (state.offset + 2 > state.bytes.length) {
      throw new CborDecodeError('CBOR truncated 2-byte argument');
    }
    const value = (state.bytes[state.offset]! << 8) | state.bytes[state.offset + 1]!;
    state.offset += 2;
    return value;
  }
  if (additionalInfo === 26) {
    if (state.offset + 4 > state.bytes.length) {
      throw new CborDecodeError('CBOR truncated 4-byte argument');
    }
    const view = new DataView(state.bytes.buffer, state.bytes.byteOffset + state.offset, 4);
    state.offset += 4;
    return view.getUint32(0, false);
  }
  if (additionalInfo === 27) {
    if (state.offset + 8 > state.bytes.length) {
      throw new CborDecodeError('CBOR truncated 8-byte argument');
    }
    const view = new DataView(state.bytes.buffer, state.bytes.byteOffset + state.offset, 8);
    const big = view.getBigUint64(0, false);
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new CborDecodeError('CBOR 64-bit integer exceeds safe integer range');
    }
    state.offset += 8;
    return Number(big);
  }
  throw new CborDecodeError(`CBOR unsupported additional info ${additionalInfo}`);
}

function readBytesSlice(state: DecodeState, length: number): Uint8Array {
  if (length < 0 || state.offset + length > state.bytes.length) {
    throw new CborDecodeError('CBOR byte/text string length exceeds input bounds');
  }
  const slice = state.bytes.subarray(state.offset, state.offset + length);
  state.offset += length;
  return slice;
}

function readArray(state: DecodeState, length: number, depth: number): CborValue[] {
  if (length > MAX_CBOR_ITEMS) {
    throw new CborDecodeError('CBOR array exceeds maximum item limit');
  }
  const result: CborValue[] = [];
  for (let i = 0; i < length; i++) {
    result.push(readItem(state, depth + 1));
  }
  return result;
}

function readMap(state: DecodeState, length: number, depth: number): Map<CborMapKey, CborValue> {
  if (length > MAX_CBOR_ITEMS) {
    throw new CborDecodeError('CBOR map exceeds maximum item limit');
  }
  const map = new Map<CborMapKey, CborValue>();
  for (let i = 0; i < length; i++) {
    const rawKey = readItem(state, depth + 1);
    if (typeof rawKey !== 'number' && typeof rawKey !== 'string') {
      throw new CborDecodeError('CBOR map key must be an integer or text string');
    }
    if (map.has(rawKey)) {
      throw new CborDecodeError('CBOR map contains duplicate key');
    }
    const val = readItem(state, depth + 1);
    map.set(rawKey, val);
  }
  return map;
}

function readSimpleValue(additionalInfo: number): boolean | null {
  if (additionalInfo === 20) return false;
  if (additionalInfo === 21) return true;
  if (additionalInfo === 22) return null;
  throw new CborDecodeError(`CBOR unsupported simple/float value ${additionalInfo}`);
}

function readItem(state: DecodeState, depth: number): CborValue {
  if (depth > MAX_CBOR_DEPTH) {
    throw new CborDecodeError('CBOR nesting depth exceeds limit');
  }
  state.items += 1;
  if (state.items > MAX_CBOR_ITEMS) {
    throw new CborDecodeError('CBOR item count exceeds limit');
  }
  if (state.offset >= state.bytes.length) {
    throw new CborDecodeError('CBOR unexpected end of input');
  }

  const initialByte = state.bytes[state.offset]!;
  state.offset += 1;
  const majorType = initialByte >> 5;
  const additionalInfo = initialByte & 0x1f;

  if (majorType === 0) {
    return readUint(state, additionalInfo);
  }
  if (majorType === 1) {
    const n = readUint(state, additionalInfo);
    const neg = -1 - n;
    if (!Number.isSafeInteger(neg)) {
      throw new CborDecodeError('CBOR negative integer exceeds safe integer range');
    }
    return neg;
  }
  if (majorType === 2) {
    const len = readUint(state, additionalInfo);
    return new Uint8Array(readBytesSlice(state, len));
  }
  if (majorType === 3) {
    const len = readUint(state, additionalInfo);
    const slice = readBytesSlice(state, len);
    try {
      return textDecoder.decode(slice);
    } catch {
      throw new CborDecodeError('CBOR invalid UTF-8 text string');
    }
  }
  if (majorType === 4) {
    const len = readUint(state, additionalInfo);
    return readArray(state, len, depth);
  }
  if (majorType === 5) {
    const len = readUint(state, additionalInfo);
    return readMap(state, len, depth);
  }
  if (majorType === 7) {
    return readSimpleValue(additionalInfo);
  }
  throw new CborDecodeError(`CBOR unsupported major type ${majorType}`);
}

/**
 * Decodes one CBOR value starting at `startOffset` and returns both the decoded value and the byte offset immediately
 * following it. Used to read a COSE_Key prefix inside WebAuthn `authenticatorData`.
 */
export function decodeCborPrefix(
  bytes: Uint8Array,
  startOffset = 0
): { value: CborValue; nextOffset: number } {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
    throw new CborDecodeError('CBOR input must be a non-empty Uint8Array');
  }
  if (bytes.length > MAX_CBOR_BYTES) {
    throw new CborDecodeError(`CBOR input exceeds ${MAX_CBOR_BYTES} byte limit`);
  }
  if (!Number.isInteger(startOffset) || startOffset < 0 || startOffset >= bytes.length) {
    throw new CborDecodeError('CBOR start offset out of bounds');
  }
  const state: DecodeState = { bytes, offset: startOffset, items: 0 };
  const value = readItem(state, 0);
  return { value, nextOffset: state.offset };
}

/**
 * Decodes a single exact CBOR value, rejecting trailing bytes.
 */
export function decodeCborExact(bytes: Uint8Array): CborValue {
  const { value, nextOffset } = decodeCborPrefix(bytes, 0);
  if (nextOffset !== bytes.length) {
    throw new CborDecodeError('CBOR input contains trailing bytes');
  }
  return value;
}
