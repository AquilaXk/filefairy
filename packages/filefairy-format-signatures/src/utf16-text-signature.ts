/**
 * Unicode UTF-16LE text heuristic behind the little-endian BOM (`0xFF 0xFE`), used to distinguish
 * UTF-16LE text files from MPEG Layer I audio frames with CRC that begin with the same two bytes
 * (docs/policy-decisions.md, entry 333).
 */

const UTF16LE_BOM_LO = 0xff;
const UTF16LE_BOM_HI = 0xfe;
const CODE_UNIT_BYTES = 2;

const ASCII_LIMIT = 0x80;
const HIGH_SURROGATE_MIN = 0xd800;
const HIGH_SURROGATE_MAX = 0xdbff;
const LOW_SURROGATE_MIN = 0xdc00;
const LOW_SURROGATE_MAX = 0xdfff;
const NONCHAR_BLOCK_MIN = 0xfdd0;
const NONCHAR_BLOCK_MAX = 0xfdef;
const NONCHAR_FFFE = 0xfffe;
const NONCHAR_FFFF = 0xffff;

/**
 * 128-entry ASCII text classification table (1 = allowed in text, 0 = binary control byte).
 * Permits NUL (`0x00`, filtered separately by `isUtf16LeText`), standard whitespace/formatting/escape
 * controls (`0x07..0x0F`, `0x1A`, `0x1B`), and printable ASCII (`0x20..0x7E`).
 */
const ASCII_TEXT_FLAG = /* @__PURE__ */ (() => {
  const table = new Uint8Array(ASCII_LIMIT);
  table[0x00] = 1;
  for (let c = 0x07; c <= 0x0f; c += 1) table[c] = 1;
  table[0x1a] = 1;
  table[0x1b] = 1;
  for (let c = 0x20; c <= 0x7e; c += 1) table[c] = 1;
  return table;
})();

function isUnicodeNoncharacter(unit: number): boolean {
  return (
    unit === NONCHAR_FFFE ||
    unit === NONCHAR_FFFF ||
    (unit >= NONCHAR_BLOCK_MIN && unit <= NONCHAR_BLOCK_MAX)
  );
}

/**
 * Validates that `bytes` starts with a UTF-16LE BOM (`FF FE`) and contains only well-formed
 * UTF-16LE code units: no Unicode noncharacters (`U+FDD0..U+FDEF`, `U+FFFE`, `U+FFFF`), no
 * unpaired surrogate pairs (a trailing incomplete pair or odd byte at EOF is tolerated for prefix
 * sniffs), and no disallowed C0/DEL ASCII binary control codes.
 */
export function looksUcs16LittleEndian(bytes: Uint8Array): boolean {
  if (bytes.length < CODE_UNIT_BYTES || bytes[0] !== UTF16LE_BOM_LO || bytes[1] !== UTF16LE_BOM_HI) {
    return false;
  }

  let expectLowSurrogate = false;
  const end = bytes.length - 1;
  for (let pos = CODE_UNIT_BYTES; pos < end; pos += CODE_UNIT_BYTES) {
    const unit = bytes[pos] | (bytes[pos + 1] << 8);
    if (isUnicodeNoncharacter(unit)) return false;

    if (unit >= LOW_SURROGATE_MIN && unit <= LOW_SURROGATE_MAX) {
      if (!expectLowSurrogate) return false;
      expectLowSurrogate = false;
      continue;
    }

    if (expectLowSurrogate) return false;

    if (unit < ASCII_LIMIT && ASCII_TEXT_FLAG[unit] === 0) return false;
    expectLowSurrogate = unit >= HIGH_SURROGATE_MIN && unit <= HIGH_SURROGATE_MAX;
  }

  return true;
}

/**
 * Returns true when `bytes` is valid UTF-16LE text behind `FF FE` and contains no `U+0000` NUL
 * code unit (rejecting silent MPEG audio frames while allowing plain UTF-16LE text).
 */
export function isUtf16LeText(bytes: Uint8Array): boolean {
  if (!looksUcs16LittleEndian(bytes)) return false;
  const end = bytes.length - 1;
  for (let pos = CODE_UNIT_BYTES; pos < end; pos += CODE_UNIT_BYTES) {
    if (bytes[pos] === 0 && bytes[pos + 1] === 0) return false;
  }
  return true;
}
