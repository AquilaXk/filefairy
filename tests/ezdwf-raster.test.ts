import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { readDwfDocument } from '../src/lib/conversions/cad-dwf-reader';
import { DwfError } from '../src/lib/conversions/vendor/ezdwf/dwf-error';
import { decodeFaxRows, isFaxFormat, W2D_MAX_FAX_PIXELS } from '../src/lib/conversions/vendor/ezdwf/w2d-raster';
import { requireRealworldSample } from './helpers/realworld-sample';

/*
 * The fax pictures of W2D (src/lib/conversions/vendor/ezdwf/w2d-raster.ts, a translation of the Group 4 and TIFF parts of raster.rs of ezdwf with the
 * CCITT decoder of pdf.js). The vectors are written by libtiff (tiffcp, ImageMagick) from the 20 x 6 bitmap below, the Group 3X streams by the encoder
 * of this file from the WHIP description, and the real pictures are compared with the bits libtiff reads from the same TIFF.
 */
const TIMEOUT_MS = 120_000;
/** The T.6 black runs, `#`: libtiff codes the pixel value 0 of a min-is-black bitmap as a white run, so these are its pixels of value 255. */
const BITMAP = ['##.#################', '###.........########', '####.###############', '#####.#############.', '######.#############', '....................'];
const COLUMNS = 20;
const GROUP4_STRIP = '26b91c18b3416c8e18b23826c8e082740dc0040040';
const TIFFS: Record<string, string> = {
  group4: '49492a001e00000026b91c18b3416c8e18b23826c8e082740dc0040040000d000001030001000000140000000101030001000000060000000201030001000000010000000301030001000000040000000601030001000000010000000a01030001000000010000001101040001000000080000001201030001000000010000001501030001000000010000001601030001000000060000001701040001000000150000001c010300010000000100000029010300020000000000010000000000',
  group3OneDimensional: '49492a002400000000135c7060004d6a0a0026ac70c0009a98e0838009a90e08002200000e000001030001000000140000000101030001000000060000000201030001000000010000000301030001000000030000000601030001000000010000000a010300010000000100000011010400010000000800000012010300010000000100000015010300010000000100000016010300010000000600000017010400010000001b0000001c010300010000000100000024010400010000000000000029010300020000000000010000000000',
  group3TwoDimensional: '49492a00240000000019ae3830002b34140066ac70c000ac8e090019a90e0800213a06e00e000001030001000000140000000101030001000000060000000201030001000000010000000301030001000000030000000601030001000000010000000a010300010000000100000011010400010000000800000012010300010000000100000015010300010000000100000016010300010000000600000017010400010000001c0000001c010300010000000100000024010400010000000100000029010300020000000000010000000000',
  group3OneDimensionalFill: '49492a0026000000000135c706000135a828000135638600013531c10700013521c1000110000e000001030001000000140000000101030001000000060000000201030001000000010000000301030001000000030000000601030001000000010000000a010300010000000100000011010400010000000800000012010300010000000100000015010300010000000100000016010300010000000600000017010400010000001d0000001c010300010000000100000024010400010000000400000029010300020000000000010000000000',
  group3TwoDimensionalFill: '49492a002600000000019ae383000159a0a0019ab1c30001591c1200019a90e0800109d037000e000001030001000000140000000101030001000000060000000201030001000000010000000301030001000000030000000601030001000000010000000a010300010000000100000011010400010000000800000012010300010000000100000015010300010000000100000016010300010000000600000017010400010000001d0000001c010300010000000100000024010400010000000500000029010300020000000000010000000000',
};

const bytes = (hex: string): Buffer => Buffer.from(hex, 'hex');

/** The packed rows as text, `#` for a 1 bit. */
function rowsToText(packed: Uint8Array, columns: number): string[] {
  const stride = Math.ceil(columns / 8);
  const rows: string[] = [];
  for (let row = 0; row < packed.length / stride; row += 1) {
    let text = '';
    for (let column = 0; column < columns; column += 1) text += (packed[row * stride + (column >> 3)] >> (7 - (column & 7))) & 1 ? '#' : '.';
    rows.push(text);
  }
  return rows;
}

function failureOf(run: () => unknown): DwfError {
  try {
    run();
  } catch (error) {
    if (error instanceof DwfError) return error;
    throw error;
  }
  throw new Error('no error');
}

describe('Group 4', () => {
  it('a bare T.6 stream decodes to the bitmap that was encoded', () => {
    expect(rowsToText(decodeFaxRows('group4', COLUMNS, 6, bytes(GROUP4_STRIP)), COLUMNS)).toEqual(BITMAP);
  });

  it('the same stream behind a TIFF header is read through its strip tags, and the photometric tag is not read', () => {
    expect(rowsToText(decodeFaxRows('group4x_mapped', COLUMNS, 6, bytes(TIFFS.group4)), COLUMNS)).toEqual(BITMAP);
    // The photometric tag (262) of this file is min-is-black (1); flipping it to min-is-white changes nothing.
    const flipped = bytes(TIFFS.group4);
    const entries = flipped.readUInt16LE(0x1e);
    for (let index = 0; index < entries; index += 1) {
      const entry = 0x1e + 2 + 12 * index;
      if (flipped.readUInt16LE(entry) === 262) flipped.writeUInt16LE(0, entry + 8);
    }
    expect(rowsToText(decodeFaxRows('group4x_mapped', COLUMNS, 6, flipped), COLUMNS)).toEqual(BITMAP);
  });

  it('clears the bits after the last column of a row', () => {
    const packed = decodeFaxRows('group4', COLUMNS, 6, bytes(GROUP4_STRIP));
    for (let row = 0; row < 6; row += 1) expect(packed[row * 3 + 2] & 0x0f).toBe(0);
  });

  it('refuses data that ends before its rows, a TIFF of another size, a strip outside the data and a picture over the limit', () => {
    expect(failureOf(() => decodeFaxRows('group4', COLUMNS, 7, bytes(GROUP4_STRIP))).kind).toBe('InvalidImage');
    expect(failureOf(() => decodeFaxRows('group4', COLUMNS, 6, bytes(GROUP4_STRIP).subarray(0, 9))).message).toMatch(/ends after \d of 6 rows/);
    expect(failureOf(() => decodeFaxRows('group4', COLUMNS, 6, Buffer.alloc(0))).kind).toBe('InvalidImage');
    expect(failureOf(() => decodeFaxRows('group4x_mapped', COLUMNS, 5, bytes(TIFFS.group4))).message).toContain('TIFF is 20x6 pixels, the record says 20x5');
    expect(failureOf(() => decodeFaxRows('group4x_mapped', COLUMNS, 6, bytes(TIFFS.group4).subarray(0, 20))).message).toContain('TIFF directory is truncated');
    const outside = bytes(TIFFS.group4);
    outside.writeUInt32LE(900, 0x1e + 2 + 12 * 6 + 8);
    expect(failureOf(() => decodeFaxRows('group4x_mapped', COLUMNS, 6, outside)).message).toContain('strip lies outside');
    expect(failureOf(() => decodeFaxRows('group4', 0, 6, bytes(GROUP4_STRIP))).kind).toBe('InvalidImage');
    expect(failureOf(() => decodeFaxRows('group4', 10_001, 10_001, bytes(GROUP4_STRIP))).kind).toBe('UnsupportedImage');
    expect(W2D_MAX_FAX_PIXELS).toBe(100_000_000);
  });
});

describe('Group 3', () => {
  for (const [name, hex] of Object.entries(TIFFS).filter(([key]) => key.startsWith('group3'))) {
    it(`a TIFF strip of ${name} decodes to the bitmap that was encoded`, () => {
      expect(rowsToText(decodeFaxRows('group3x_mapped', COLUMNS, 6, bytes(hex)), COLUMNS)).toEqual(BITMAP);
    });
  }
});

/** Modified Huffman codes of the T.4 tables for the runs the test uses (a run of 0 to 20 pixels; the decoder reads each back, which checks them). */
const WHITE = ['00110101', '000111', '0111', '1000', '1011', '1100', '1110', '1111', '10011', '10100', '00111', '01000', '001000', '000011', '110100', '110101', '101010', '101011', '0100111', '0001100', '0001000'];
const BLACK = ['0000110111', '010', '11', '10', '011', '0011', '0010', '00011', '000101', '000100', '0000100', '0000101', '0000111', '00000100', '00000111', '000011000', '0000010111', '0000011000', '0000001000', '00001100111', '00001101000'];

/** The bits of one raster of `text` (`#` black) as runs, white first. */
function runBits(text: string): string {
  let bits = '';
  let black = false;
  let run = 0;
  for (const character of `${text}${text.endsWith('#') ? '.' : '#'}`) {
    if ((character === '#') === black) {
      run += 1;
      continue;
    }
    bits += (black ? BLACK : WHITE)[run];
    black = !black;
    run = 1;
  }
  return bits;
}

function group3x(rasters: Array<{ method: 0 | 1 | 2; text: string }>, previous = ''): Buffer {
  let bits = '';
  let last = previous;
  for (const { method, text } of rasters) {
    if (method === 0) bits += `00${runBits(text)}`;
    else if (method === 1) bits += `01${runBits([...text].map((c, at) => ((c === '#') !== ((last[at] ?? '.') === '#') ? '#' : '.')).join(''))}`;
    else bits += `10${[...text].map((c) => (c === '#' ? '1' : '0')).join('')}`;
    last = text;
  }
  bits = bits.padEnd(Math.ceil(bits.length / 8) * 8, '0');
  return Buffer.from(bits.match(/.{8}/g)?.map((byte) => Number.parseInt(byte, 2)) ?? []);
}

describe('Group 3X (opcode 0x0003)', () => {
  const rasters = BITMAP.map((text, at) => ({ method: ([0, 1, 2, 0, 1, 0] as const)[at], text }));

  it('reads rasters of the three methods one bit after the other: runs, runs XOR the previous raster and uncompressed bits', () => {
    expect(rowsToText(decodeFaxRows('group3x_mapped', COLUMNS, 6, group3x(rasters)), COLUMNS)).toEqual(BITMAP);
  });

  it('reads a raster of 20 white pixels, one of 20 black ones and the uncompressed one as the same bits', () => {
    const lines = ['....................', '####################', '#.#.#.#.#.#.#.#.#.#.'];
    const packed = decodeFaxRows('group3x_mapped', COLUMNS, 3, group3x(lines.map((text, at) => ({ method: at === 2 ? 2 : 0, text }))));
    expect(rowsToText(packed, COLUMNS)).toEqual(lines);
  });

  it('refuses data that ends before its rasters and the reserved method', () => {
    const data = group3x(rasters);
    expect(failureOf(() => decodeFaxRows('group3x_mapped', COLUMNS, 7, data)).message).toBe('invalid group3x_mapped image: Group 3X data ends after 6 of 7 rasters');
    expect(failureOf(() => decodeFaxRows('group3x_mapped', COLUMNS, 1, Buffer.from([0xc0, 0x00]))).message).toBe('invalid group3x_mapped image: raster 0 uses the reserved method 3');
  });
});

describe('formats', () => {
  it('names the three fax formats of the W2D decoder', () => {
    expect(['group3x_mapped', 'group4', 'group4x_mapped', 'png', 'bitonal_mapped'].map(isFaxFormat)).toEqual([true, true, true, false, false]);
  });
});

/** The bits libtiff reads from the TIFF behind each picture (ImageMagick `-depth 8 gray:`, a pixel of value 0 is a 1 bit), as SHA-256 of the packed rows. */
const REAL = [
  { id: 'benign-documents-1588-3-namena-model.dwf', columns: 4957, rows: 4956, sha256: '3a7dfe96accd46f753b9aac96decc70a077bfc23e9f0acca5ee08e1c91bc9aac' },
  { id: 'benign-documents-1588-3-namena-model.dwf', columns: 439, rows: 277, sha256: 'fb64c39d08e83264631052261e6c35c28c507dd62a3dceb327de9ed0c6b7fc4d' },
  { id: 'benign-documents-1605-3-plan-namene-model.dwf', columns: 5274, rows: 7874, sha256: '2e1be5d47d67770f4c5e823369bbb391a6713739c6d658cf38172b89db4f0c18' },
];

describe('the Group 4X pictures of real drawings', () => {
  for (const { id, columns, rows, sha256 } of REAL) {
    it(`${id}: the ${columns} x ${rows} picture has the bits libtiff reads`, async (ctx) => {
      const { bytes: file } = await requireRealworldSample(ctx, id);
      const document = await readDwfDocument(file, id);
      const pictures = document.sheets.flatMap((sheet) => sheet.entities.flatMap((entity) => (entity.geometry.kind === 'image' ? [entity.geometry.image] : [])));
      const picture = pictures.find((candidate) => candidate.format === 'group4x_mapped' && candidate.columns === columns && candidate.rows === rows);
      if (picture === undefined) throw new Error(`no ${columns}x${rows} group4x_mapped picture in ${id}`);
      expect(createHash('sha256').update(decodeFaxRows('group4x_mapped', picture.columns, picture.rows, picture.data)).digest('hex')).toBe(sha256);
    }, TIMEOUT_MS);
  }
});
