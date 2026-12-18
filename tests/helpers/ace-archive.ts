import zlib from 'node:zlib';

/**
 * Writes ACE archives for tests from the container layout: a MAIN header record (`**ACE**`, versions, host, volume,
 * datetime, reserved bytes, advert) and FILE32/FILE64 records with their stored bytes. Entries can be stored, marked
 * as directories, encrypted with ACE's Blowfish-CBC scheme (password truncated to 50 bytes, single SHA-1 compression
 * key) or written as 64-bit response records. The writer never reads the archive back; the reader under test does.
 *
 * The Blowfish tables and key schedule in this helper follow the BSD-2-Clause ACE reader port in
 * `src/lib/conversions/archive-ace-blowfish.ts`; the licence notice is in that file and in `NOTICE`.
 */

export const ACE_ATTR_ARCHIVE = 0x20;
export const ACE_ATTR_DIRECTORY = 0x10;
export const ACE_FLAG_ADDSIZE = 1 << 0;
export const ACE_FLAG_COMMENT = 1 << 1;
export const ACE_FLAG_64BIT = 1 << 2;
export const ACE_FLAG_NTSECURITY = 1 << 10;
export const ACE_FLAG_MULTIVOLUME = 1 << 11;
export const ACE_FLAG_ADVERT = 1 << 12;
export const ACE_FLAG_CONTPREV = 1 << 12;
export const ACE_FLAG_CONTNEXT = 1 << 13;
export const ACE_FLAG_PASSWORD = 1 << 14;
export const ACE_FLAG_SOLID = 1 << 15;

const TYPE_MAIN = 0;
const TYPE_FILE32 = 1;
const TYPE_FILE64 = 3;
const BLOWFISH_BLOCK_BYTES = 8;
const BLOWFISH_P_WORDS = 18;
const BLOWFISH_S_WORDS = 256;
const BLOWFISH_BOX_WORDS = BLOWFISH_P_WORDS + 4 * BLOWFISH_S_WORDS;

const BLOWFISH_BOXES_BASE64 = [
  'iGo/JNMIo4UuihkTRHNwAyI4CaTQMZ8pmPouCIlsTuzmIShFdxPQOM9mVL5sDOk0tymswN1QfMm11YQ/FwlHtdnVFpIb+3mJpgsx',
  '0ay135jbcv0vt98a0O2v4biWfiZqRZB8upl/LPFHmaEk92yRs+LyAQgW/I6F2CBpY2lOV3Gj/likfj2T9I90lQ1Yto5yWM2Lce5K',
  'FYIdpFR7tVlawjnVMJwTYPIqI7DRxfCFYCgYeUHK7zjbuLDceY4OGDpgiw6ebD6KHrDBdxXXJ0sxvdovr3hgXGBV8yVV5pSrVapi',
  'mEhXQBToY2o5ylW2EKsqNFzMtM7oQRGvhlShk+lyfBEU7rMqvG9jXcWpLfYxGHQWPlzOHpCHmzO61q9czyRsgVMyeneGlSiYSI87',
  'r7lLaxvov8STIShmzAnYYZGpIftgrHxIMoDsXV1dhO+xdYXpAiMm3IgbZeuBPokjxayW0/NvbQ85QvSDgkQLLgQghKRK8MhpXpsf',
  'nkJoxiGabOn2YZwMZ/CI06vSoFFqaC9U2CinD5ajM1GrbAvvbuQ7ehNQ8Du6mCr7fh1l8aF2Aa85PlnKZogOQ4IZhu6MtJ9vRcOl',
  'hH2+Xos72HVv4HMgwYWfRBpApmrBVmKq004Gdz82ct/+Gz0Cm0Ik19A3SBIK0NPqD9ubwPFJyXJTB3sbmYDYedQl997o9hpQ/uM7',
  'THm2veBsl7oGwAS2T6nBxGCfQMKeXF5jJGoZr2/7aLVTbD7rsjkTb+xSOx9R/G0slTCbREWBzAm9Xq8E0OO+/Uoz3gcoD2azSy4Z',
  'V6jLwA90yEU5XwvS2/vTub3AeVUKMmAaxgCh1nlyLEH+JZ9nzKMf+/jppY74IjLb3xZ1PBVrYf3IHlAvq1IFrfq1PTJghyP9SHsx',
  'U4LfAD67V1yeoIxvyi5WhxrbaRff9qhC1cP/fijGMmesc1VPjLAnW2nIWMq7XaP/4aAR8LiYPfoQuIMh/Wy1/Epb09EteeRTmmVF',
  '+La8SY7SkJf7S9ry3eEzfsukQRP7YujG5M7ayiDvAUx3Nv6eftC0H/ErTdrblZiRkK5xjq3qoNWTa9DRjtDgJcevL1s8jreUdY77',
  '4vaPZCsS8hK4iIgc8A2QoF6tTxzDj2iR8c/RrcGosxgiLy93Fw6+/i116qEfAosPzKDl6HRvtdbzrBiZ4onO4E+otLfgE/2BO8R8',
  '2ait0maiXxYFd5WAFHPMk3cUGiFlIK3mhvq1d/VCVMfPNZ37DK/N66CJPnvTG0HWSX4eri0OJQBes3EguwBoIq/guFebNmQkHrkJ',
  '8B2RY1Wqpt9ZiUPBeH9TWtmiW30gxbnlAnYDJoOpz5ViaBnIEUFKc07KLUezSqkUe1IAURsVKVOaP1cP1uTGm7x2pGArAHTmgbVv',
  'uggf6RtXa+yW8hXZDSohZWO2tvm55y4FNP9kVoXFXS2wU6GPn6mZR7oIageFbulwektEKbO1Lgl12yMmGcSwpm6tfd+nSbhg7pxm',
  'su2PcYyq7P8XmmlsUmRW4Z6xwqUCNhkpTAl1QBNZoD46GOSamFQ/ZZ1CW9bkj2vWP/eZB5zSofUw6O/mOC1NwV0l8IYg3Uwm63CE',
  'xumCY17MHgI/a2gJye+6PhQYlzyhcGprhDV/aIbioFIFU5y3NwdQqhyEBz5crt5/7ER9jrjyFlc32jqwDQxQ8AQfHPD/swACGvUM',
  'rrJ0tTxYeoMlvSEJ3PkTkdH2L6l8c0cylAFH9SKB5eU63NrCNzR2tcin3fOaRmFEqQ4D0A8+x8jsQR51pJnNOOIvDuo7obuAMjGz',
  'Phg4i1ROCLltTwMNQm+/BAr2kBK4LHl8lyRysHlWr4mvvB93mt4QCJPZEq6Lsy4/z9wfchJVJHFrLubdGlCHzYSfGEdYehfaCHS8',
  'mp+8jH1L6Trseuz6HYXbZkMJY9LDZMRHGBzvCNkVMjc7Q90WusIkQ02hElHEZSoCAJRQ3eQ6E57433FVTjEQ1nesgZsZEV/xVjUE',
  'a8ej1zsYETwJpSRZ7eaP8vr78Zcsv7qebjwVHnBF44axb+nqCl4OhrMqPloc5x93+gY9TrncZSkPHeeZ1ok+gCXIZlJ4yUwuarMQ',
  'nLoOFcZ46uKUUzz8pfQtCh6nTvfyPSsdNg8mORlgecIZCKcjUrYSE/du/q3rZh/D6pVFvOODyHum0Td/sSj/jAHv3TLDpVpsvoUh',
  'WGUCmKtoD6XO7juVL9utfe8qhC9uWyi2IRVwYQcpdUfd7BAVn2EwqMwTlr1h6x7+NAPPYwOqkFxztTmicEwLnp7VFN6qy7yGzO6n',
  'LGJgq1yrnG6E87KvHotkyvC9GblpI6BQu1plMlpoQLO0KjzV6Z4x97ghwBkLVJuZoF+Hfpn3lah9PWKaiDf4dy3jl1+T7RGBEmgW',
  'KYg1DtYf5seh396WmbpYeKWE9VdjciIb/8ODm5ZGwhrrCrPNVDAuU+RI2Y8oMbxt7/LrWOr/xjRh7Sj+czx87tkUSl3jt2ToFF0Q',
  'QuATPiC24u5F6quqoxVPbNvQT8v6QvRCx7W7au8dO09lBSHNQZ55HtjHTYWGakdL5FBigT3yoWLPRiaNW6CDiPyjtsfBwyQVf5J0',
  'y2kLioRHhbKSVgC/WwmdSBmtdLFiFAAOgiMqjUJY6vVVDD70rR1hcD8jkvByM0F+k43x7F/W2zsibFk33nxgdO7Lp/KFQG4yd86E',
  'gAemnlD4GVXY7+g1l9lhqqdpqcIGDMX8qwRa3MoLgC56RJ6ENEXDBWfV/cmeHg7T23PbzYhVEHnaX2dAQ2fjZTTExdg4PnGe+Cg9',
  'IP9t8echPhVKPbCPK5/j5vetg9toWj3p90CBlBwmTPY0KWmU9yAVQffUAnYua/S8aACi1HEkCNRq9CAzt9S3Q69hAFAu9jkeRkUk',
  'l3RPIRRAiIu/HfyVTa+RtZbT3fRwRS+gZuwJvL+Fl70D0G2sfwSFyzGzJ+uWQTn9VeZHJdqaCsqrJXhQKPQpBFPahiwK+2226WIU',
  '3GgAaUjXpMAOaO6NoSei/j9PjK2H6AbgjLW21vR6fB7OquxfN9OZo3jOQiprQDWe/iC5hfPZq9c57otOEjv3+skdVhhtSzFmoyay',
  'l+PqdPpuOjJDW93350Fo+yB4yk71CvuXs/7YrFZARSeVSLo6OlNVh42DILepa/5LlZbQvGeoVViaFaFjKanMM9vhmVZKKqb5JTE/',
  'HH70XnwxKZAC6Pj9cC8nBFwVu4DjLCgFSBXBlSJtxuQ/E8FI3IYPx+7J+QcPHwRBpHlHQBduiF3rUV8y0cCb1Y/BvPJkNRFBNHh7',
  'JWCcKmCj6PjfG2xjH8K0Eg6eMuEC0U9mrxWB0crglSNr4ZI+M2ILJDsiub7uDqKyhZkNuuaMDHLeKPeiLUV4EtD9lLeVYgh9ZPD1',
  'zOdvo0lU+kh9hyf9ncMejT7zQWNHCnT/Lpmrbm86N/349GDcEqj43euhTOEbmQ1rbtsQVXvGNyxnbTvUZScE6NDcxw0p8aP/AMyS',
  'Dzm1C+0Pafufe2acfdvOC8+RoKNeFdmILxO7JK1bUb95lHvr1jt2sy45N3lZEcyX4iaALTEu9KetQmg7K2rGzEx1EhzxLng3QhJq',
  '51GSt+a7oQZQY/tLGBBrGvrtyhHYvSU9ycPh4lkWQkSGExIKbuwM2Srqq9VOZ69kX6iG2ojpv77+w+RkV4C8nYbA9/D4e3hgTWAD',
  'YEaD/dGwHzj2BK5Fd8z8Ntcza0KDcase8IdBgLBfXgA8vlegdySu6L2ZQkZVYS5Yv4/0WE6i/d3yOO909MK9iYfD+WZTdI6zyFXy',
  'dbS52fxGYSbreoTfHYt5DmqE4pVfkY5ZbkZwV7QgkVXVjEzeAsnhrAu50AWCu0hiqBGeqXR1thl/twncqeChCS1mM0YyxAIfWuiM',
  'vvAJJaCZShD+bh0dPbka36SlCw/yhqFp8Wgog9q33P4GOVebzuKhUn/NTwFeEVD6gwanxLUCoCfQ5g0njPiaQYY/dwZMYMO1Bqhh',
  'KHoX8OCG9cCqWGAAYn3cMNee5hFj6jgjlN3CUzQWwsJW7su73ra8kKF9/Ot2HVnOCeQFb4gBfEs9CnI5JHySfF9y44a5nU1ytFvB',
  'Gvy4ntN4VVTttaX8CNN8PdjED61NXu9QHvjmYbHZFIWiPBNRbOfH1W/ETuFWzr8qNjfIxt00MprXEoJjko76DmfgAGBAN845Os/1',
  '+tM3d8KrGy3FWp5nsFxCN6NPQCeC076bvJmdjhHVFXMPv34cLdZ7xADHaxuMt0WQoSG+sW6ytG42ai+rSFd5bpS80najxsjCSWXu',
  '+A9Tfd6NRh0Kc9XGTdBM27s5KVBGuqnoJpWsBONevvDV+qGaUS1q4ozvYyLuhpq4wonA9i4kQ6oDHqWk0PKcumHAg01q6ZtQFeWP',
  '1ltkuvmiJijhOjqnhpWpS+liVe/T7y/H2vdS92lvBD9ZCvp3FankgAGGsIet5gmbk+U+O1r9kOmX1zSe2bfwLFGLKwI6rNWWfaZ9',
  'AdY+z9EoLX18zyWfH5u48q1ytNZaTPWIWnGsKeDmpRng/aywR5v6k+2NxNPozFc7KClm1fgoLhN5kQFfeFVgde1EDpb3jF7T49Rt',
  'BRW6bfSIJWGhA73wZAUVnuvDoleQPOwaJ5cqBzqpm20/G/UhYx77Zpz1GfPcJijZM3X1/VWxgjRWA7s8uooRd1Eo+NkKwmdRzKtf',
  'kq3MURfoTY7cMDhiWJ03kfkgk8KQeurOez77ZM4hUTK+T3d+47aoRj0pw2lT3kiA5hNkEAiuoiSybd39LYVpZiEHCQpGmrPdwEVk',
  'z95sWK7IIBzd975bQI1YG38B0sy747Rrfmqi3UX/WTpECjU+1c20vKjO6nK7hGT6rhJmjUdvPL9j5JvSnl0vVBt3wq5wY072jQ0O',
  'dFcTW+dxFnL4XX1TrwjLQEDM4rROakbSNISvFQEoBLDhHTqYlbSfuAZIoG7Ogjs/b4KrIDVLHRoB+CdyJ7FgFWHcP5PnK3k6u70l',
  'RTThOYigS3nOUbfJMi/Juh+gfsgc4PbRx7zDEQHPx6rooUmHkBqavU/Uy97a0DjaCtUqwzkDZzaRxnwx+Y1PK7Hgt1me9zq79UP/',
  'GdXynEXZJywil78q/OYVcfyRDyUVlJthk+X665y2zllkqMLRqLoSXgfBtgxqBeNlUNIQQqQDyw5u7OA725gWvqCYTGTpeDIylR+f',
  '35LT4Cs0oNMe8nGJQXQKG4w0o0sgcb7F2DJ2w42fNd8uL5mbR28L5h3x4w9U2kzlkdjaHs95Ys5vfj7NZrEYFgUdLP3F0o+EmSL7',
  '9lfzI/UjdjKmMTWokwLNzFZigfCstet1Wpc2Fm7Mc9KIkmKW3tBJuYEbkFBMFFbGcb3HxuYKFHoyBtDhRZp78sP9U6rJAA+oYuK/',
  'Jbv20r01BWkScSICBLJ8z8u2K5x2zcA+EVPT40AWYL2rOPCtRyWcIDi6ds5G98Whr3dgYHUgTv7LhdiN6Iqw+ap6fqr5TFzCSBmM',
  'ivsC5GrDAfnh69Zp+NSQoN5cpi0lCT+f5gjCMmFOt1vid87j349X5nLDOg==',
].join('');

const BLOWFISH_BOXES = (() => {
  const raw = Buffer.from(BLOWFISH_BOXES_BASE64, 'base64');
  if (raw.length !== BLOWFISH_BOX_WORDS * 4) throw new Error('Invalid test Blowfish table');
  const boxes = new Uint32Array(BLOWFISH_BOX_WORDS);
  for (let i = 0; i < boxes.length; i++) boxes[i] = raw.readUInt32LE(i * 4);
  return boxes;
})();

const BF_P = BLOWFISH_BOXES.subarray(0, BLOWFISH_P_WORDS);
const BF_S = [
  BLOWFISH_BOXES.subarray(BLOWFISH_P_WORDS, BLOWFISH_P_WORDS + BLOWFISH_S_WORDS),
  BLOWFISH_BOXES.subarray(BLOWFISH_P_WORDS + BLOWFISH_S_WORDS, BLOWFISH_P_WORDS + 2 * BLOWFISH_S_WORDS),
  BLOWFISH_BOXES.subarray(BLOWFISH_P_WORDS + 2 * BLOWFISH_S_WORDS, BLOWFISH_P_WORDS + 3 * BLOWFISH_S_WORDS),
  BLOWFISH_BOXES.subarray(BLOWFISH_P_WORDS + 3 * BLOWFISH_S_WORDS, BLOWFISH_P_WORDS + 4 * BLOWFISH_S_WORDS),
];

function add32(a: number, b: number): number {
  return (a + b) >>> 0;
}

function rot32(value: number, bits: number): number {
  return ((value << bits) | (value >>> (32 - bits))) >>> 0;
}

function aceBlowfishKey(password: Buffer): Uint32Array {
  const pwd = password.length > 50 ? password.subarray(0, 50) : password;
  const block = Buffer.alloc(60);
  pwd.copy(block, 0);
  block[pwd.length] = 0x80;
  const schedule = new Array<number>(80).fill(0);
  for (let i = 0; i < 15; i++) schedule[i] = block.readUInt32LE(i * 4);
  schedule[15] = (pwd.length << 3) >>> 0;
  for (let i = 16; i < 80; i++) {
    schedule[i] = (schedule[i - 16] ^ schedule[i - 14] ^ schedule[i - 8] ^ schedule[i - 3]) >>> 0;
  }
  let a = 0x67452301;
  let b = 0xefcdab89;
  let c = 0x98badcfe;
  let d = 0x10325476;
  let e = 0xc3d2e1f0;
  for (let i = 0; i < 80; i++) {
    const f = i < 20 ? ((b & c) | (~b & d)) >>> 0 : i < 40 ? (b ^ c ^ d) >>> 0 : i < 60 ? ((b & c) | (b & d) | (c & d)) >>> 0 : (b ^ c ^ d) >>> 0;
    const constant = i < 20 ? 0x5a827999 : i < 40 ? 0x6ed9eba1 : i < 60 ? 0x8f1bbcdc : 0xca62c1d6;
    const next = add32(add32(add32(add32(rot32(a, 5), f), e), schedule[i]), constant);
    e = d;
    d = c;
    c = rot32(b, 30);
    b = a;
    a = next;
  }
  return Uint32Array.from([
    add32(a, 0x67452301),
    add32(b, 0xefcdab89),
    add32(c, 0x98badcfe),
    add32(d, 0x10325476),
    add32(e, 0xc3d2e1f0),
  ]);
}

/** Encrypts bytes the way an encrypted ACE entry stores them: standard Blowfish-CBC with a zero IV and the ACE key. */
export class AceBlowfishEncryptor {
  private readonly p = new Uint32Array(BLOWFISH_P_WORDS);
  private readonly s: [Uint32Array, Uint32Array, Uint32Array, Uint32Array] = [
    new Uint32Array(BLOWFISH_S_WORDS),
    new Uint32Array(BLOWFISH_S_WORDS),
    new Uint32Array(BLOWFISH_S_WORDS),
    new Uint32Array(BLOWFISH_S_WORDS),
  ];
  private lastCl = 0;
  private lastCr = 0;

  constructor(password: string) {
    const key = aceBlowfishKey(Buffer.from(password, 'utf8'));
    for (let i = 0; i < BLOWFISH_P_WORDS; i++) this.p[i] = (BF_P[i] ^ key[i % key.length]) >>> 0;
    for (let box = 0; box < 4; box++) this.s[box].set(BF_S[box]);
    let l = 0;
    let r = 0;
    for (let i = 0; i < BLOWFISH_P_WORDS; i += 2) {
      [l, r] = this.encryptBlock(l, r);
      this.p[i] = l;
      this.p[i + 1] = r;
    }
    for (let box = 0; box < 4; box++) {
      for (let j = 0; j < BLOWFISH_S_WORDS; j += 2) {
        [l, r] = this.encryptBlock(l, r);
        this.s[box][j] = l;
        this.s[box][j + 1] = r;
      }
    }
  }

  private func(x: number): number {
    const s = this.s;
    const h = add32(s[0][x >>> 24], s[1][(x >>> 16) & 0xff]);
    return add32((h ^ s[2][(x >>> 8) & 0xff]) >>> 0, s[3][x & 0xff]);
  }

  private encryptBlock(left: number, right: number): [number, number] {
    let l = left;
    let r = right;
    for (let i = 0; i < 16; i += 2) {
      l = (l ^ this.p[i]) >>> 0;
      r = (r ^ this.func(l)) >>> 0;
      r = (r ^ this.p[i + 1]) >>> 0;
      l = (l ^ this.func(r)) >>> 0;
    }
    l = (l ^ this.p[16]) >>> 0;
    r = (r ^ this.p[17]) >>> 0;
    return [r, l];
  }

  encrypt(data: Buffer): Buffer {
    if (data.length % BLOWFISH_BLOCK_BYTES !== 0) throw new Error('ACE Blowfish data must be a multiple of 8 bytes');
    const output = Buffer.allocUnsafe(data.length);
    for (let offset = 0; offset < data.length; offset += BLOWFISH_BLOCK_BYTES) {
      const plainLeft = data.readUInt32LE(offset);
      const plainRight = data.readUInt32LE(offset + 4);
      const [cipherLeft, cipherRight] = this.encryptBlock(
        (plainLeft ^ this.lastCl) >>> 0,
        (plainRight ^ this.lastCr) >>> 0
      );
      this.lastCl = cipherLeft;
      this.lastCr = cipherRight;
      output.writeUInt32LE(cipherLeft, offset);
      output.writeUInt32LE(cipherRight, offset + 4);
    }
    return output;
  }
}

/** ACE CRC-32 is the bitwise inverse of the standard CRC-32; the header CRC is its lower half. */
export function aceCrc32(data: Buffer): number {
  return (zlib.crc32(data) ^ 0xffffffff) >>> 0;
}

function aceCrc16(data: Buffer): number {
  return aceCrc32(data) & 0xffff;
}

function headerRecord(body: Buffer): Buffer {
  const record = Buffer.alloc(4 + body.length);
  record.writeUInt16LE(aceCrc16(body), 0);
  record.writeUInt16LE(body.length, 2);
  body.copy(record, 4);
  return record;
}

export interface AceRawEntry {
  name: string | Buffer;
  /** Plain bytes the entry holds, or the stored bytes when `stored` is given. */
  data: Buffer;
  /** Compression method written in the header; the writer stores bytes as given for method 0. */
  method?: number;
  quality?: number;
  params?: number;
  attribute?: number;
  dosDateTime?: number;
  /** Bytes written in place of the plain data (packed or already encrypted representation). */
  stored?: Buffer;
  /** Password whose ACE Blowfish-CBC cipher wraps the packed bytes. */
  password?: string;
  /** CRC written in the header; defaults to the ACE CRC-32 of `data` (0 for empty data). */
  crc?: number;
  /** Declared original size; defaults to `data.length`. */
  uncompressedSize?: number;
  /** Emits a FILE64 record instead of FILE32. */
  is64?: boolean;
  /** Optional NT security descriptor bytes, written with FLAG_NTSECURITY. */
  ntSecurity?: Buffer;
  contPrev?: boolean;
  contNext?: boolean;
  /** Extra header flags ORed into the record. */
  extraFlags?: number;
}

export interface AceBuildOptions {
  solid?: boolean;
  volume?: number;
  multivolume?: boolean;
  advert?: string;
  /** Bytes before the MAIN header, e.g. a self-extracting stub. */
  prefix?: Buffer;
}

function nameBytesOf(name: string | Buffer): Buffer {
  return Buffer.isBuffer(name) ? name : Buffer.from(name, 'utf8');
}

function fileRecord(entry: AceRawEntry): Buffer {
  const method = entry.method ?? 0;
  if (method !== 0 && entry.stored === undefined) {
    throw new Error(`test ACE writer needs stored bytes for method ${method}`);
  }
  const is64 = entry.is64 ?? false;
  const compressedSize = entry.stored ?? entry.data;
  const packed = entry.password !== undefined
    ? new AceBlowfishEncryptor(entry.password).encrypt(compressedSize)
    : compressedSize;
  const nameBytes = nameBytesOf(entry.name);
  const uncompressedSize = entry.uncompressedSize ?? entry.data.length;
  const crc = entry.crc ?? (entry.data.length > 0 ? aceCrc32(entry.data) : 0);
  const dosDateTime = entry.dosDateTime ?? 0;
  const attribute = entry.attribute ?? ACE_ATTR_ARCHIVE;
  const quality = entry.quality ?? 0;
  const params = entry.params ?? 0;
  const flags = ACE_FLAG_ADDSIZE
    | (is64 ? ACE_FLAG_64BIT : 0)
    | (entry.password !== undefined ? ACE_FLAG_PASSWORD : 0)
    | (entry.ntSecurity !== undefined ? ACE_FLAG_NTSECURITY : 0)
    | (entry.contPrev ? ACE_FLAG_CONTPREV : 0)
    | (entry.contNext ? ACE_FLAG_CONTNEXT : 0)
    | (entry.extraFlags ?? 0);

  const fixed = Buffer.alloc(3 + (is64 ? 16 : 8) + 20);
  fixed[0] = is64 ? TYPE_FILE64 : TYPE_FILE32;
  fixed.writeUInt16LE(flags, 1);
  let at = 3;
  if (is64) {
    fixed.writeBigUInt64LE(BigInt(packed.length), at);
    fixed.writeBigUInt64LE(BigInt(uncompressedSize), at + 8);
  } else {
    fixed.writeUInt32LE(packed.length, at);
    fixed.writeUInt32LE(uncompressedSize, at + 4);
  }
  at += is64 ? 16 : 8;
  fixed.writeUInt32LE(dosDateTime, at);
  fixed.writeUInt32LE(attribute, at + 4);
  fixed.writeUInt32LE(crc, at + 8);
  fixed[at + 12] = method;
  fixed[at + 13] = quality;
  fixed.writeUInt16LE(params, at + 14);
  fixed.writeUInt16LE(nameBytes.length, at + 18);

  const parts: Buffer[] = [fixed, nameBytes];
  if (entry.ntSecurity !== undefined) {
    const securitySize = Buffer.alloc(2);
    securitySize.writeUInt16LE(entry.ntSecurity.length, 0);
    parts.push(securitySize, entry.ntSecurity);
  }
  return Buffer.concat([headerRecord(Buffer.concat(parts)), packed]);
}

function mainRecord(options: AceBuildOptions): Buffer {
  const advert = Buffer.from(options.advert ?? '', 'utf8');
  const flags = (options.solid ? ACE_FLAG_SOLID : 0)
    | (options.multivolume ? ACE_FLAG_MULTIVOLUME : 0)
    | (advert.length > 0 ? ACE_FLAG_ADVERT : 0);
  const body = Buffer.alloc(27);
  body[0] = TYPE_MAIN;
  body.writeUInt16LE(flags, 1);
  body.write('**ACE**', 3, 'latin1');
  body[10] = 10;
  body[11] = 20;
  body[12] = 2;
  body[13] = options.volume ?? 0;
  body.writeUInt32LE(0, 14);
  body[26] = advert.length;
  return headerRecord(advert.length > 0 ? Buffer.concat([body, advert]) : body);
}

/** Builds an ACE archive from raw entry descriptions, in order. */
export function buildAceArchive(entries: AceRawEntry[], options: AceBuildOptions = {}): Buffer {
  const parts: Buffer[] = [];
  if (options.prefix !== undefined) parts.push(options.prefix);
  parts.push(mainRecord(options), ...entries.map(fileRecord));
  return Buffer.concat(parts);
}

/** A stored ACE archive: every entry's bytes are written unchanged with method 0. */
export function buildStoredAce(
  entries: Array<{ name: string | Buffer; data: Buffer; dosDateTime?: number; attribute?: number }>,
  options: AceBuildOptions = {}
): Buffer {
  return buildAceArchive(
    entries.map((entry) => ({
      name: entry.name,
      data: entry.data,
      method: 0,
      ...(entry.dosDateTime !== undefined ? { dosDateTime: entry.dosDateTime } : {}),
      ...(entry.attribute !== undefined ? { attribute: entry.attribute } : {}),
    })),
    options
  );
}
