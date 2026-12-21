import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { convertFont } from '../src/lib/conversions/font';
import { decompressMtx } from '../src/lib/conversions/font-eot-mtx';
import { ConversionFailedError } from '../src/lib/types';
import { requireRealworldSample } from './helpers/realworld-sample';

/**
 * An Embedded OpenType file declares in its header (Flags, offset 12) whether the font data is compressed with MicroType Express
 * (0x4) or XOR-encrypted with 0x50 (0x10000000). The reader XOR-decrypts 0x50 payloads, decompresses valid MicroType Express
 * (MTX) streams into standard SFNT tables, and fails closed on corrupt MTX streams or non-sfnt payloads.
 */

const EOT_LP_SIGNATURE_OFFSET = 34;
const FLAGS_OFFSET = 12;
const XOR_FLAG = 0x10000000;
const XOR_KEY = 0x50;
const sourceFont = fs.readFileSync(path.join(__dirname, 'fixtures', 'woff2', 'dejavu-sans-latin.reference.woff2'));

async function eotOf(): Promise<Buffer> {
  return (await convertFont(sourceFont, 'woff2', 'eot', {}, 'dejavu.woff2')).buffer;
}

describe('the flags of an EOT header', () => {
  it('reads XOR-encrypted font data as the font it hides', async () => {
    const plain = await eotOf();
    const fontDataSize = plain.readUInt32LE(4);
    const hidden = Buffer.from(plain);
    for (let at = hidden.length - fontDataSize; at < hidden.length; at += 1) hidden[at] ^= XOR_KEY;
    hidden.writeUInt32LE(plain.readUInt32LE(FLAGS_OFFSET) | XOR_FLAG, FLAGS_OFFSET);
    const fromPlain = (await convertFont(plain, 'eot', 'ttf', {}, 'plain.eot')).buffer;
    const fromHidden = (await convertFont(hidden, 'eot', 'ttf', {}, 'hidden.eot')).buffer;
    expect(fromHidden.equals(fromPlain)).toBe(true);
  });

  it('refuses invalid MicroType Express compressed payloads by name', async () => {
    const compressed = Buffer.from(await eotOf());
    compressed.writeUInt32LE(compressed.readUInt32LE(FLAGS_OFFSET) | 0x4, FLAGS_OFFSET);
    const attempt = convertFont(compressed, 'eot', 'ttf', {}, 'compressed.eot');
    await expect(attempt).rejects.toBeInstanceOf(ConversionFailedError);
    await expect(attempt).rejects.toThrow(/MicroType Express/);
  });

  it('refuses font data that is no sfnt instead of making a font of the file', async () => {
    const damaged = Buffer.from(await eotOf());
    damaged.fill(0x41, damaged.length - damaged.readUInt32LE(4), damaged.length - damaged.readUInt32LE(4) + 64);
    await expect(convertFont(damaged, 'eot', 'ttf', {}, 'damaged.eot')).rejects.toThrow(/Invalid SFNT font: the directory of \d+ tables is cut short/);
  });

  it('refuses a file whose declared font data does not fit', async () => {
    const lying = Buffer.from(await eotOf());
    lying.writeUInt32LE(lying.length + 1, 4);
    await expect(convertFont(lying, 'eot', 'ttf', {}, 'lying.eot')).rejects.toThrow(/does not fit/);
  });

  for (const id of ['plex-ibmplexsansarabic-bold.eot', 'plex-ibmplexsansarabic-light.eot']) {
    it(`decompresses MicroType Express EOT ${id} to valid sfnt, otf, woff, woff2 and svg`, async (ctx) => {
      const { bytes } = await requireRealworldSample(ctx, id);
      expect(bytes.readUInt32LE(FLAGS_OFFSET) & 0x4).toBe(0x4);
      expect(bytes.readUInt16LE(EOT_LP_SIGNATURE_OFFSET)).toBe(0x504c);
      const ttf = (await convertFont(bytes, 'eot', 'ttf', {}, id)).buffer;
      expect(ttf.readUInt32BE(0)).toBe(0x00010000);
      // Verify whole-font SFNT checksum equals 0xB1B0AFBA.
      let sum = 0;
      for (let i = 0; i < ttf.length; i += 4) sum = (sum + ttf.readUInt32BE(i)) >>> 0;
      expect(sum).toBe(0xb1b0afba);
      const otf = (await convertFont(bytes, 'eot', 'otf', {}, id)).buffer;
      expect(otf.subarray(0, 4).toString('latin1')).toBe('OTTO');
      const woff = (await convertFont(bytes, 'eot', 'woff', {}, id)).buffer;
      expect(woff.subarray(0, 4).toString('latin1')).toBe('wOFF');
      const woff2 = (await convertFont(bytes, 'eot', 'woff2', {}, id)).buffer;
      expect(woff2.subarray(0, 4).toString('latin1')).toBe('wOF2');
      const svg = (await convertFont(bytes, 'eot', 'svg', {}, id)).buffer.toString('utf8');
      expect(svg).toContain('<font');
      expect(svg).toContain('<glyph');
    });
  }

  it('decodes an EOT that combines XOR encryption (0x10000000) and MicroType Express compression (0x4)', async (ctx) => {
    const { bytes } = await requireRealworldSample(ctx, 'plex-ibmplexsansarabic-bold.eot');
    const fontDataSize = bytes.readUInt32LE(4);
    const wrapped = Buffer.from(bytes);
    for (let at = wrapped.length - fontDataSize; at < wrapped.length; at += 1) wrapped[at] ^= XOR_KEY;
    wrapped.writeUInt32LE(bytes.readUInt32LE(FLAGS_OFFSET) | XOR_FLAG, FLAGS_OFFSET);
    const plain = (await convertFont(bytes, 'eot', 'ttf', {}, 'plain.eot')).buffer;
    const xored = (await convertFont(wrapped, 'eot', 'ttf', {}, 'xored.eot')).buffer;
    expect(xored.equals(plain)).toBe(true);
  });

  it('fails closed on hostile or malformed MicroType Express headers and streams', () => {
    expect(() => decompressMtx(Buffer.alloc(5))).toThrow(/shorter than the 10-byte MTX header/);
    expect(() => decompressMtx(Buffer.from([0, 0, 0, 1, 0, 0, 10, 0, 0, 10]))).toThrow(/unsupported MTX version/);
    expect(() => decompressMtx(Buffer.from([4, 0, 0, 1, 0, 0, 10, 0, 0, 10]))).toThrow(/unsupported MTX version/);
    // offset2 < 10
    expect(() => decompressMtx(Buffer.from([3, 0, 0, 1, 0, 0, 5, 0, 0, 10]))).toThrow(/invalid MTX stream offsets/);
    // offset3 < offset2
    expect(() => decompressMtx(Buffer.from([3, 0, 0, 1, 0, 0, 12, 0, 0, 10, 0, 0]))).toThrow(/invalid MTX stream offsets/);
    // offset3 > payload length
    expect(() => decompressMtx(Buffer.from([3, 0, 0, 1, 0, 0, 10, 0, 0, 99]))).toThrow(/invalid MTX stream offsets/);
    // Truncated LZCOMP stream declaring huge 24-bit output length (0xFFFFFF) on 4 bytes
    expect(() => decompressMtx(Buffer.from([3, 0, 0x10, 0, 0, 0, 14, 0, 0, 14, 0x7f, 0xff, 0xff, 0x00]))).toThrow(ConversionFailedError);
  });

  it('decompresses compressed and uncompressed CTF hdmx and VDMX tables and rejects malformed VDMX/RLE streams', () => {
    // Minimal W3C MTX LZCOMP literal-only encoder for testing hdmx/VDMX/RLE decompression paths.
    const encodeLzcompLiteral = (payload: Uint8Array, usingRle: boolean): Uint8Array => {
      const bits: number[] = [];
      const pushBits = (val: number, n: number): void => {
        for (let i = n - 1; i >= 0; i--) bits.push((val >>> i) & 1);
      };
      pushBits(usingRle ? 1 : 0, 1);
      pushBits(payload.length, 24);
      let numDistRanges = 1;
      while (1 + (1 << (3 * numDistRanges)) - 1 < payload.length) numDistRanges += 1;
      const range = 256 + 8 * numDistRanges + 3;
      const size = 2 * range;
      const up = new Int16Array(size);
      const left = new Int16Array(size);
      const right = new Int16Array(size);
      const code = new Int16Array(size);
      const weight = new Int32Array(size);
      const symIdx = new Int16Array(range);
      for (let i = 2; i < size; i++) {
        up[i] = i >> 1;
        weight[i] = 1;
      }
      for (let i = 1; i < range; i++) {
        left[i] = 2 * i;
        right[i] = 2 * i + 1;
      }
      for (let i = 0; i < range; i++) {
        code[i] = -1;
        code[range + i] = i;
        left[range + i] = -1;
        right[range + i] = -1;
        symIdx[i] = range + i;
      }
      const initW = (a: number): number => {
        if (code[a] < 0) weight[a] = initW(left[a]) + initW(right[a]);
        return weight[a];
      };
      const swap = (a: number, b: number): void => {
        const [la, ra, ca, wa] = [left[a], right[a], code[a], weight[a]];
        [left[a], right[a], code[a], weight[a]] = [left[b], right[b], code[b], weight[b]];
        [left[b], right[b], code[b], weight[b]] = [la, ra, ca, wa];
        if (code[a] < 0) {
          up[left[a]] = a;
          up[right[a]] = a;
        } else symIdx[code[a]] = a;
        if (code[b] < 0) {
          up[left[b]] = b;
          up[right[b]] = b;
        } else symIdx[code[b]] = b;
      };
      const update = (a: number): void => {
        while (a !== 1) {
          const wa = weight[a];
          let b = a - 1;
          if (weight[b] === wa) {
            do b -= 1;
            while (b > 0 && weight[b] === wa);
            b += 1;
            if (b > 1 && b !== a) {
              swap(a, b);
              a = b;
            }
          }
          weight[a] = wa + 1;
          a = up[a];
        }
        weight[1] += 1;
      };
      initW(1);
      if (range > 256 && range < 512) {
        update(symIdx[256]);
        update(symIdx[257]);
        for (let i = 0; i < 12; i++) update(symIdx[range - 3]);
        for (let i = 0; i < 6; i++) update(symIdx[range - 2]);
      } else {
        for (let j = 0; j < 2; j++) for (let i = 0; i < range; i++) update(symIdx[i]);
      }
      for (const byte of payload) {
        const start = symIdx[byte];
        const pathBits: number[] = [];
        let cur = start;
        while (cur !== 1) {
          const p = up[cur];
          pathBits.push(right[p] === cur ? 1 : 0);
          cur = p;
        }
        for (let k = pathBits.length - 1; k >= 0; k--) bits.push(pathBits[k]);
        update(start);
      }
      const out = new Uint8Array(Math.ceil(bits.length / 8));
      for (let i = 0; i < bits.length; i++) if (bits[i]) out[i >> 3] |= 0x80 >>> (i & 7);
      return out;
    };

    const encodeMagnitudeBits = (values: number[]): Buffer => {
      const bitList: number[] = [];
      for (const v of values) {
        const mag = Math.abs(v);
        for (let i = 0; i < mag; i++) bitList.push(1);
        bitList.push(0);
        if (mag > 0) bitList.push(v > 0 ? 0 : 1);
      }
      const out = Buffer.alloc(Math.ceil(bitList.length / 8));
      for (let i = 0; i < bitList.length; i++) if (bitList[i]) out[i >> 3] |= 1 << (i & 7);
      return out;
    };

    const packCtfSfnt = (tables: Array<[string, Buffer]>): Buffer => {
      const dirSize = 12 + tables.length * 16;
      let total = dirSize;
      for (const [, buf] of tables) total += (buf.length + 3) & ~3;
      const out = Buffer.alloc(total);
      out.writeUInt32BE(0x00010000, 0);
      out.writeUInt16BE(tables.length, 4);
      let at = dirSize;
      tables.forEach(([tag, buf], idx) => {
        out.write(tag, 12 + idx * 16, 4, 'latin1');
        out.writeUInt32BE(at, 12 + idx * 16 + 8);
        out.writeUInt32BE(buf.length, 12 + idx * 16 + 12);
        buf.copy(out, at);
        at += (buf.length + 3) & ~3;
      });
      return out;
    };

    const wrapMtx = (s1Raw: Uint8Array, usingRle = false): Buffer => {
      const s1 = encodeLzcompLiteral(s1Raw, usingRle);
      const off2 = 10 + s1.length;
      const out = Buffer.alloc(off2);
      out[0] = 2; // version 2
      out[1] = 0;
      out[2] = 0x40;
      out[3] = 0;
      out[4] = (off2 >>> 16) & 0xff;
      out[5] = (off2 >>> 8) & 0xff;
      out[6] = off2 & 0xff;
      out[7] = (off2 >>> 16) & 0xff;
      out[8] = (off2 >>> 8) & 0xff;
      out[9] = off2 & 0xff;
      out.set(s1, 10);
      return out;
    };

    const head = Buffer.alloc(54);
    head.writeUInt16BE(1000, 18); // unitsPerEm = 1000
    const maxp = Buffer.alloc(6);
    maxp.writeUInt16BE(2, 4); // numGlyphs = 2
    const hhea = Buffer.alloc(36);
    hhea.writeUInt16BE(2, 34); // numHMetrics = 2
    const hmtx = Buffer.alloc(8);
    hmtx.writeUInt16BE(500, 0); // glyph 0 aw = 500
    hmtx.writeUInt16BE(750, 4); // glyph 1 aw = 750

    // Compressed hdmx: 1 record (ppem=16, maxWidth=14, sizeDeviceRecord=4), surprises [+1, -1]
    // Predicted at ppem=16, upem=1000: aw=500 -> 8, aw=750 -> 12 => actual widths [9, 11].
    const hdmxHdr = Buffer.alloc(10);
    hdmxHdr.writeUInt16BE(0, 0); // version 0
    hdmxHdr.writeUInt16BE(1, 2); // numRecords 1
    hdmxHdr.writeInt32BE(4, 4); // sizeDeviceRecord 4
    hdmxHdr[8] = 16; // ppem
    hdmxHdr[9] = 11; // maxWidth
    const ctfHdmx = Buffer.concat([hdmxHdr, encodeMagnitudeBits([1, -1])]);

    // Compressed VDMX: version=0, numRecs=1, numRatios=2 (both pointing to group 0 at offset 18)
    // Group 0: recs=2, yMaxMult=2048 (1.0x), yMinMult=512 (0.25x); entries: ppem=8 (+0), yMax=9 (+1), yMin=-2 (0); ppem=10 (+1 over 9), yMax=10 (0), yMin=-3 (-1 over -3? wait: -trunc((10*512+1024)/2048)=-3, err=-1 => -4)
    const vdmxHdr = Buffer.alloc(18);
    vdmxHdr.writeUInt16BE(0, 0); // version
    vdmxHdr.writeUInt16BE(1, 2); // numRecs = 1
    vdmxHdr.writeUInt16BE(2, 4); // numRatios = 2
    vdmxHdr.writeUInt16BE(18, 14); // offset[0]
    vdmxHdr.writeUInt16BE(18, 16); // offset[1]
    const vdmxGrpHdr = Buffer.alloc(6);
    vdmxGrpHdr.writeUInt16BE(2, 0); // recs = 2
    vdmxGrpHdr.writeInt16BE(2048, 2); // yMaxMult = 1.0
    vdmxGrpHdr.writeInt16BE(512, 4); // yMinMult = 0.25
    const ctfVdmx = Buffer.concat([vdmxHdr, vdmxGrpHdr, encodeMagnitudeBits([0, 1, 0, 1, 0, -1])]);

    const sfnt = decompressMtx(
      wrapMtx(
        packCtfSfnt([
          ['head', head],
          ['maxp', maxp],
          ['hhea', hhea],
          ['hmtx', hmtx],
          ['hdmx', ctfHdmx],
          ['VDMX', ctfVdmx],
        ])
      )
    );
    const findTable = (font: Buffer, tag: string): Buffer => {
      const count = font.readUInt16BE(4);
      for (let i = 0; i < count; i++) {
        const t = font.subarray(12 + i * 16, 16 + i * 16).toString('latin1');
        if (t === tag) {
          const off = font.readUInt32BE(12 + i * 16 + 8);
          const len = font.readUInt32BE(12 + i * 16 + 12);
          return font.subarray(off, off + len);
        }
      }
      throw new Error(`missing table ${tag}`);
    };
    const outHdmx = findTable(sfnt, 'hdmx');
    expect(outHdmx.readUInt16BE(0)).toBe(0);
    expect(outHdmx.readUInt16BE(2)).toBe(1);
    expect(outHdmx.readInt32BE(4)).toBe(4);
    expect([outHdmx[8], outHdmx[9], outHdmx[10], outHdmx[11]]).toEqual([16, 11, 9, 11]);

    const outVdmx = findTable(sfnt, 'VDMX');
    expect(outVdmx.readUInt16BE(0)).toBe(0);
    expect(outVdmx.readUInt16BE(2)).toBe(1);
    expect(outVdmx.readUInt16BE(14)).toBe(18);
    expect(outVdmx.readUInt16BE(16)).toBe(18);
    expect(outVdmx.readUInt16BE(18)).toBe(2); // recs
    expect([outVdmx[20], outVdmx[21]]).toEqual([8, 10]); // startsz=8, endsz=10
    expect([outVdmx.readUInt16BE(22), outVdmx.readInt16BE(24), outVdmx.readInt16BE(26)]).toEqual([8, 9, -2]);
    expect([outVdmx.readUInt16BE(28), outVdmx.readInt16BE(30), outVdmx.readInt16BE(32)]).toEqual([10, 10, -4]);

    // Uncompressed VDMX fallback (version = 0xFFFF - 1 = 0xFFFE -> restored to 1)
    const rawVdmx = Buffer.from(outVdmx);
    rawVdmx.writeUInt16BE(0xfffe, 0);
    const sfntRawVdmx = decompressMtx(
      wrapMtx(
        packCtfSfnt([
          ['head', head],
          ['maxp', maxp],
          ['VDMX', rawVdmx],
        ])
      )
    );
    expect(findTable(sfntRawVdmx, 'VDMX').readUInt16BE(0)).toBe(1);

    // Malformed VDMX claiming 1 group (numRecs=1) but referencing 2 distinct offsets must fail closed.
    const badVdmx = Buffer.from(ctfVdmx);
    badVdmx.writeUInt16BE(24, 16);
    expect(() =>
      decompressMtx(
        wrapMtx(
          packCtfSfnt([
            ['head', head],
            ['maxp', maxp],
            ['VDMX', badVdmx],
          ])
        )
      )
    ).toThrow(/exceeding numRecs/);

    // Truncated RLE stream (escape byte 0xaa followed by trailing escape 0xaa with no count byte) must fail closed.
    expect(() => decompressMtx(wrapMtx(Uint8Array.from([0xaa, 0x01, 0xaa]), true))).toThrow(/truncated LZCOMP run-length/);
  });
});
