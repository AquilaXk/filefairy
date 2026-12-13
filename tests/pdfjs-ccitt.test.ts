import { describe, expect, it } from 'vitest';
import { CCITT_MAX_COLUMNS, CCITTFaxDecoder, CcittFaxError, type CCITTFaxDecoderOptions } from '../src/lib/conversions/ccitt-fax-decoder';
import { encodeCcittG4 } from '../src/lib/conversions/ccitt-g4';

/*
 * Clean-room ITU-T T.4/T.6 CCITT fax decoder (src/lib/conversions/ccitt-fax-decoder.ts). The Group 4 stream is the strip of a
 * 20 x 6 TIFF written by libtiff from a min-is-black bitmap. libtiff codes the pixel value 0 as a T.6 white run, so the T.6 black pixels (the 1 bits of
 * BlackIs1) are the pixels of value 255: the pattern below is that of the black runs, `#` for black.
 */
const BITMAP = ['##.#################', '###.........########', '####.###############', '#####.#############.', '######.#############', '....................'];
const GROUP4 = Buffer.from('26b91c18b3416c8e18b23826c8e082740dc0040040', 'hex');

const options = (overrides: Partial<CCITTFaxDecoderOptions>): CCITTFaxDecoderOptions => ({
  K: -1,
  EndOfLine: false,
  EncodedByteAlign: false,
  Columns: 20,
  Rows: 6,
  EndOfBlock: true,
  BlackIs1: true,
  ...overrides,
});

const sourceOf = (bytes: Uint8Array) => {
  let position = 0;
  return { next: (): number => (position < bytes.length ? bytes[position++] : -1) };
};

/** The rows the decoder gives, as text with `#` for a black pixel. */
function decodeRows(bytes: Uint8Array, decoderOptions: CCITTFaxDecoderOptions): string[] {
  const decoder = new CCITTFaxDecoder(sourceOf(bytes), decoderOptions);
  const stride = Math.ceil(decoderOptions.Columns / 8);
  const rows: string[] = [];
  for (let row = 0; row < decoderOptions.Rows; row += 1) {
    let text = '';
    for (let index = 0; index < stride; index += 1) {
      const byte = decoder.readNextChar();
      expect(byte).toBeGreaterThanOrEqual(0);
      for (let bit = 0; bit < 8 && text.length < decoderOptions.Columns; bit += 1) text += (byte >> (7 - bit)) & 1 ? '#' : '.';
    }
    rows.push(text);
  }
  return rows;
}

describe('CCITTFaxDecoder', () => {
  it('decodes a Group 4 strip to the bitmap that was encoded, black as 1', () => {
    expect(decodeRows(GROUP4, options({}))).toEqual(BITMAP);
  });

  it('gives the white pixels as 1 without BlackIs1', () => {
    const decoder = new CCITTFaxDecoder(sourceOf(GROUP4), options({ BlackIs1: false }));
    expect(decoder.readNextChar()).toBe(0b00100000);
    const white = new CCITTFaxDecoder(sourceOf(Buffer.from([0xf0, 0x01, 0x00, 0x10])), options({ BlackIs1: false, Columns: 8, Rows: 4 }));
    expect([white.readNextChar(), white.readNextChar()]).toEqual([0xff, 0xff]);
  });

  it('gives the bytes of the last row when the data ends with it, and -1 after them', () => {
    const decoder = new CCITTFaxDecoder(sourceOf(GROUP4), options({}));
    const bytes: number[] = [];
    for (let byte = decoder.readNextChar(); byte !== -1 && bytes.length < 100; byte = decoder.readNextChar()) bytes.push(byte);
    expect(bytes.length).toBe(3 * 6);
    expect(decoder.readNextChar()).toBe(-1);
  });

  it('counts the codes it could not read and decodes the rest of the row', () => {
    const decoder = new CCITTFaxDecoder(sourceOf(Buffer.from([0x00, 0x00, 0x00])), options({ Rows: 1 }));
    expect(decoder.readNextChar()).toBe(0);
    expect(decoder.badCodes).toBe(1);
  });

  it('reads bits and one-dimensional rows from the first bit when StartAtFirstBit is set', () => {
    // Method 01, then a row of 20 pixels: white 3 (1000), black 2 (11), white 15 (110101), and padding.
    const bits = '01' + '1000' + '11' + '110101' + '000000';
    const data = Buffer.from(bits.match(/.{8}/g)?.map((byte) => Number.parseInt(byte, 2)) ?? []);
    const decoder = new CCITTFaxDecoder(sourceOf(data), options({ K: 0, StartAtFirstBit: true }));
    expect(decoder.hasBits()).toBe(true);
    expect(decoder.readBits(2)).toBe(1);
    const last = decoder.readRunLengthRow();
    expect(last).toBe(2);
    expect(Array.from(decoder.codingLine.subarray(0, last + 1))).toEqual([3, 5, 20]);
    expect(decoder.readBits(6)).toBe(0);
    expect(decoder.hasBits()).toBe(false);
    expect(decoder.readBits(3)).toBe(0);
    // Without the option the constructor skips a leading end-of-line code (000000000001), as it does for a Group 3 stream.
    const eol = Buffer.from([0x00, 0x1c]);
    expect(new CCITTFaxDecoder(sourceOf(eol), options({ K: 0 })).readBits(4)).toBe(0b1100);
    expect(new CCITTFaxDecoder(sourceOf(eol), options({ K: 0, StartAtFirstBit: true })).readBits(4)).toBe(0);
  });

  it('refuses the options it has no buffer for with a typed error', () => {
    for (const bad of [{ Columns: 0 }, { Columns: CCITT_MAX_COLUMNS + 1 }, { Columns: 1.5 }, { Rows: -1 }, { K: 0.5 }]) {
      expect(() => new CCITTFaxDecoder(sourceOf(GROUP4), options(bad))).toThrow(CcittFaxError);
    }
    expect(() => new CCITTFaxDecoder({} as never, options({}))).toThrow(CcittFaxError);
  });

  it('round-trips encodeCcittG4 across narrow, unaligned, and wide (extended make-up) bitmaps', () => {
    for (const [width, height] of [
      [1, 3],
      [7, 5],
      [8, 4],
      [9, 6],
      [137, 11],
      [3000, 4],
    ] as const) {
      const stride = Math.ceil(width / 8);
      const raster = new Uint8Array(stride * height);
      // Fill with white (1 bits in encodeCcittG4) then paint deterministic black runs (0 bits).
      raster.fill(0xff);
      for (let y = 0; y < height; y += 1) {
        const rowOff = y * stride;
        for (let x = 0; x < width; x += 1) {
          const isBlack = y === 1 ? true : y === 2 ? false : ((x + y * 3) % (y + 2) === 0 || (width > 2000 && x >= 50 && x < 2850));
          if (isBlack) {
            raster[rowOff + (x >> 3)] &= ~(0x80 >> (x & 7));
          }
        }
        const tail = width & 7;
        if (tail !== 0) {
          // Unused padding bits remain 1 (white) in input raster.
          raster[rowOff + stride - 1] |= (1 << (8 - tail)) - 1;
        }
      }
      const encoded = encodeCcittG4({ width, height, data: raster }, 256 * 1024);
      expect(encoded).not.toBeNull();
      const decoder = new CCITTFaxDecoder(sourceOf(encoded!), {
        K: -1,
        EndOfLine: false,
        EncodedByteAlign: false,
        Columns: width,
        Rows: height,
        EndOfBlock: true,
        BlackIs1: false,
      });
      const decoded = new Uint8Array(stride * height);
      for (let i = 0; i < decoded.length; i += 1) {
        const b = decoder.readNextChar();
        expect(b).toBeGreaterThanOrEqual(0);
        decoded[i] = b;
      }
      expect(decoder.readNextChar()).toBe(-1);
      expect(decoder.badCodes).toBe(0);
      // Compare all active pixel bits (masking trailing padding bits on partial last byte).
      const tail = width & 7;
      const lastMask = tail === 0 ? 0xff : (0xff << (8 - tail)) & 0xff;
      for (let y = 0; y < height; y += 1) {
        for (let b = 0; b < stride; b += 1) {
          const mask = b === stride - 1 ? lastMask : 0xff;
          expect(decoded[y * stride + b] & mask, `${width}x${height} row ${y} byte ${b}`).toBe(raster[y * stride + b] & mask);
        }
      }
    }
  });

  it('fails closed without hanging or overrunning buffers on adversarial make-up and zero-advance floods', () => {
    // Flood of extended 2560 make-up code ('000000011111') in 1D mode for a narrow 20-column row.
    const makeupBits = '000000011111'.repeat(64);
    const makeupBytes = Buffer.from(makeupBits.match(/.{8}/g)!.map((b) => Number.parseInt(b, 2)));
    const dec1 = new CCITTFaxDecoder(sourceOf(makeupBytes), options({ K: 0, Columns: 20, Rows: 1, StartAtFirstBit: true }));
    dec1.readRunLengthRow();
    expect(dec1.badCodes).toBeGreaterThan(0);

    // Flood of Horizontal mode ('001') with white 0 ('00110101') + black 0 ('0000110111') in Group 4 mode.
    const zeroPairBits = '001001101010000110111'.repeat(64);
    const paddedZeroBits = zeroPairBits.padEnd(Math.ceil(zeroPairBits.length / 8) * 8, '0');
    const zeroBytes = Buffer.from(paddedZeroBits.match(/.{8}/g)!.map((b) => Number.parseInt(b, 2)));
    const dec2 = new CCITTFaxDecoder(sourceOf(zeroBytes), options({ K: -1, Columns: 20, Rows: 1 }));
    expect(dec2.readNextChar()).toBeGreaterThanOrEqual(0);
    expect(dec2.badCodes).toBeGreaterThan(0);
  });

  it('handles Group 3 1D/2D byte alignment, no-EOL 2D tags, EOL resync, optional EOLs, Rows=0, and odd-width trailing bit polarity', () => {
    const pack = (bits: string): Uint8Array => {
      const padded = bits.padEnd(Math.ceil(bits.length / 8) * 8, '0');
      const out = new Uint8Array(padded.length / 8);
      for (let i = 0; i < out.length; i += 1) out[i] = Number.parseInt(padded.slice(i * 8, i * 8 + 8), 2);
      return out;
    };
    const align = (bits: string): string => bits.padEnd(Math.ceil(bits.length / 8) * 8, '0');
    const drain = (dec: CCITTFaxDecoder): number[] => {
      const out: number[] = [];
      for (let b = dec.readNextChar(); b >= 0 && out.length < 128; b = dec.readNextChar()) out.push(b);
      return out;
    };

    const W0 = '00110101';
    const W4 = '1011';
    const W8 = '10011';
    const W16 = '101010';
    const B4 = '011';
    const B5 = '0011';
    const B8 = '000101';
    const B16 = '0000010111';
    const EOL = '000000000001';

    // Group 3 1D (K=0) with EncodedByteAlign=true and EndOfLine=true
    const g3Aligned = pack(
      align(EOL + W4 + B4 + W8) +
        align(EOL + W0 + B8 + W8) +
        align(EOL + W16) +
        EOL.repeat(6)
    );
    const d1 = new CCITTFaxDecoder(
      sourceOf(g3Aligned),
      options({ K: 0, EndOfLine: true, EncodedByteAlign: true, Columns: 16, Rows: 3 })
    );
    expect(drain(d1)).toEqual([15, 0, 255, 0, 0, 0]);
    expect(d1.badCodes).toBe(0);

    // Group 3 2D (K=4) without EOLs (EndOfLine=false) alternating 1D/2D rows
    const g3NoEol2d = pack('1' + W4 + B4 + W8 + '0' + '1' + '011' + '1' + '0' + '010' + '000010' + '1');
    const d2 = new CCITTFaxDecoder(
      sourceOf(g3NoEol2d),
      options({ K: 4, EndOfLine: false, EncodedByteAlign: false, Columns: 16, Rows: 3, EndOfBlock: false })
    );
    expect(drain(d2)).toEqual([15, 0, 15, 128, 30, 0]);
    expect(d2.badCodes).toBe(0);

    // Group 3 2D (K=4) with fill bits + EOL + Rows=0 terminated by RTC
    const g3Rtc = pack('000' + EOL + '1' + W4 + B4 + W8 + '0000' + EOL + '0' + '1' + '011' + '1' + (EOL + '1').repeat(6));
    const d3 = new CCITTFaxDecoder(
      sourceOf(g3Rtc),
      options({ K: 4, EndOfLine: true, EncodedByteAlign: false, Columns: 16, Rows: 0 })
    );
    expect(drain(d3)).toEqual([15, 0, 15, 128]);
    expect(d3.badCodes).toBe(0);

    // Group 3 1D (K=0, EndOfLine=true) resynchronizing to EOL after trailing garbage bits
    const g3Resync = pack(EOL + W4 + B4 + W8 + '11111111' + EOL + W0 + B8 + W8 + EOL);
    const d4 = new CCITTFaxDecoder(
      sourceOf(g3Resync),
      options({ K: 0, EndOfLine: true, EncodedByteAlign: false, Columns: 16, Rows: 2 })
    );
    expect(drain(d4)).toEqual([15, 0, 255, 0]);
    expect(d4.badCodes).toBe(0);

    // Group 3 1D (K=0, EndOfLine=false) with optional inter-row EOLs still decodes all rows
    const g3OptEol = pack(EOL + W4 + B4 + W8 + EOL + W8 + B8 + EOL);
    const d5 = new CCITTFaxDecoder(
      sourceOf(g3OptEol),
      options({ K: 0, EndOfLine: false, EncodedByteAlign: false, Columns: 16, Rows: 2 })
    );
    expect(drain(d5)).toEqual([15, 0, 0, 255]);
    expect(d5.badCodes).toBe(0);

    // Group 4 odd width (13 cols) with EncodedByteAlign=true, Rows=0, and exact trailing bit polarity
    const g4Odd = pack(align('001' + W4 + B5 + '1') + align('111') + EOL + EOL);
    const d6 = new CCITTFaxDecoder(
      sourceOf(g4Odd),
      options({ K: -1, EndOfLine: false, EncodedByteAlign: true, Columns: 13, Rows: 0, BlackIs1: false })
    );
    expect(drain(d6)).toEqual([240, 120, 240, 120]);
    expect(d6.badCodes).toBe(0);

    const g4OddBlack1 = pack('001' + W4 + B5 + '1' + EOL + EOL);
    const d7 = new CCITTFaxDecoder(
      sourceOf(g4OddBlack1),
      options({ K: -1, EndOfLine: false, EncodedByteAlign: false, Columns: 13, Rows: 1, BlackIs1: true })
    );
    expect(drain(d7)).toEqual([15, 135]);
    expect(d7.badCodes).toBe(0);

    // Group 4 Horizontal mode reaching exact end of line (a1 === cols, run2 === 0) followed by Pass mode
    const g4HorizEnd = pack('001' + W0 + B16 + '1' + '001' + B16 + W0 + '0001' + EOL + EOL);
    const d8 = new CCITTFaxDecoder(
      sourceOf(g4HorizEnd),
      options({ K: -1, EndOfLine: false, EncodedByteAlign: false, Columns: 16, Rows: 3, BlackIs1: true })
    );
    expect(drain(d8)).toEqual([255, 255, 255, 255, 0, 0]);
    expect(d8.badCodes).toBe(0);

    // Group 4 with leading fill zeros + EOL skips the leading EOL before decoding rows; bare EOFB still yields 0 bytes.
    const g4LeadingEol = pack('0000' + EOL + '001' + W4 + B4 + '1' + EOL + EOL);
    const d9 = new CCITTFaxDecoder(
      sourceOf(g4LeadingEol),
      options({ K: -1, EndOfLine: false, EncodedByteAlign: false, Columns: 16, Rows: 1, BlackIs1: true })
    );
    expect(drain(d9)).toEqual([15, 0]);
    expect(d9.badCodes).toBe(0);

    const g4EmptyEofb = pack(EOL + EOL);
    const d10 = new CCITTFaxDecoder(
      sourceOf(g4EmptyEofb),
      options({ K: -1, EndOfLine: false, EncodedByteAlign: false, Columns: 16, Rows: 0, BlackIs1: true })
    );
    expect(drain(d10)).toEqual([]);
    expect(d10.badCodes).toBe(0);

    // readBits(32) does not wrap `(1 << 32) - 1` to 0 at byte-aligned or unaligned offsets.
    const d11 = new CCITTFaxDecoder(
      sourceOf(new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0xaa])),
      options({ K: 0, Columns: 16, Rows: 1, StartAtFirstBit: true })
    );
    expect(d11.readBits(32)).toBe(0xdeadbeef);
    expect(d11.readBits(8)).toBe(0xaa);
    const d12 = new CCITTFaxDecoder(
      sourceOf(new Uint8Array([0xff, 0x12, 0x34, 0x56, 0x78])),
      options({ K: 0, Columns: 16, Rows: 1, StartAtFirstBit: true })
    );
    expect(d12.readBits(4)).toBe(0xf);
    expect(d12.readBits(32)).toBe(0xf1234567);
  });
});
