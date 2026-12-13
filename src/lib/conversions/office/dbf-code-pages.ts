import iconv from 'iconv-lite';

/**
 * Maps the dBASE / Visual FoxPro Language Driver ID (LDID, header byte 29, per the MS-XBASE /
 * Visual FoxPro `CPDBF()` specification) to the corresponding `iconv-lite` code page name.
 * Driver ID `0x00` (unspecified) and unsupported legacy pages (`0x68`, `0x69`) intentionally
 * remain unmapped so the caller falls back to UTF-8 / Windows-1252 detection.
 */

const LDID_BY_CODE_PAGE: ReadonlyArray<readonly [string, readonly number[]]> = [
  ['cp437', [0x01, 0x09, 0x0b, 0x0d, 0x0f, 0x11, 0x15, 0x18, 0x19, 0x1b]],
  ['cp850', [0x02, 0x0a, 0x0e, 0x10, 0x12, 0x14, 0x16, 0x1a, 0x1d, 0x25, 0x37]],
  ['cp1252', [0x03, 0x57, 0x58, 0x59]],
  ['macintosh', [0x04]],
  ['cp865', [0x08, 0x17, 0x66]],
  ['cp932', [0x13, 0x7b]],
  ['cp863', [0x1c]],
  ['cp852', [0x1f, 0x22, 0x23, 0x40, 0x64]],
  ['cp860', [0x24]],
  ['cp866', [0x26, 0x65]],
  ['cp936', [0x4d, 0x7a]],
  ['cp949', [0x4e, 0x79]],
  ['cp950', [0x4f, 0x78]],
  ['cp874', [0x50, 0x7c]],
  ['cp861', [0x67]],
  ['cp737', [0x6a]],
  ['cp857', [0x6b]],
  ['cp1255', [0x7d]],
  ['cp1256', [0x7e]],
  ['maccyrillic', [0x96]],
  ['maccenteuro', [0x97]],
  ['macgreek', [0x98]],
  ['cp1250', [0xc8]],
  ['cp1251', [0xc9]],
  ['cp1254', [0xca]],
  ['cp1253', [0xcb]],
];

const LDID_TABLE_SIZE = 256;
const CODE_PAGE_BY_LDID: ReadonlyArray<string | undefined> = (() => {
  const table = new Array<string | undefined>(LDID_TABLE_SIZE);
  for (const [codePage, ids] of LDID_BY_CODE_PAGE) {
    for (const id of ids) {
      table[id] = codePage;
    }
  }
  return table;
})();

const ASCII_LIMIT = 0x80;

/** Returns the `iconv-lite` code page for a dBASE language driver byte, or undefined if unmapped. */
export function dbfCodePageForLdid(ldid: number): string | undefined {
  return ldid >= 0 && ldid < LDID_TABLE_SIZE ? CODE_PAGE_BY_LDID[ldid] : undefined;
}

/** Decodes `slice` with `codePage`, bypassing `iconv-lite` when every byte is pure 7-bit ASCII. */
export function decodeDbfBytes(slice: Buffer, codePage: string): string {
  for (let i = 0; i < slice.length; i += 1) {
    if (slice[i] >= ASCII_LIMIT) return iconv.decode(slice, codePage);
  }
  return slice.toString('latin1');
}
