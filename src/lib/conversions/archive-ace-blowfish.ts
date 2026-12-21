/**
 * ACE Blowfish-CBC decryption, ported from the BSD-2-Clause ACE archive reader whose licence notice follows. The
 * port keeps the reader's key derivation (one SHA-1 compression with shortened padding, password truncated to 50
 * bytes), its Blowfish tables and its CBC chaining, adding explicit bounds checks and typed buffer errors.
 *
 * Redistribution and use in source and binary forms, with or without modification, are permitted provided that the
 * following conditions are met:
 *
 * 1. Redistributions of source code must retain the above copyright notice, this list of conditions, and the following
 *    disclaimer.
 *
 * 2. Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the
 *    following disclaimer in the documentation and/or other materials provided with the distribution.
 *
 * THIS SOFTWARE IS PROVIDED BY THE AUTHOR ``AS IS'' AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED
 * TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL
 * THE AUTHOR BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING,
 * BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS
 * INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
 * (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE
 * POSSIBILITY OF SUCH DAMAGE.
 *
 * Copyright (c) 2017-2026, Daniel Roethlisberger and contributors. All rights reserved.
 */
import { CorruptStreamError } from '../conversion-errors';

const SHA1_A = 0x67452301;
const SHA1_B = 0xefcdab89;
const SHA1_C = 0x98badcfe;
const SHA1_D = 0x10325476;
const SHA1_E = 0xc3d2e1f0;
const SHA1_ROUND1 = 0x5a827999;
const SHA1_ROUND2 = 0x6ed9eba1;
const SHA1_ROUND3 = 0x8f1bbcdc;
const SHA1_ROUND4 = 0xca62c1d6;
const SHA1_BLOCK_UINTS = 15;
const SHA1_SCHEDULE_UINTS = 80;
const SHA1_PADDING_BYTES = 60;
const MAX_PASSWORD_BYTES = 50;
const BLOWFISH_BLOCK_BYTES = 8;
const BLOWFISH_P_WORDS = 18;
const BLOWFISH_S_WORDS = 256;
const BLOWFISH_BOX_WORDS = BLOWFISH_P_WORDS + 4 * BLOWFISH_S_WORDS;

/**
 * Blowfish P and S boxes, little-endian 32-bit words, kept as one base64 block so the large fixed tables stay a
 * compact literal of the same bytes the source lists as integers.
 */
const BLOWFISH_BOXES_BASE64 = [
  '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',
].join('');

function loadBlowfishBoxes(): Uint32Array {
  const raw = Buffer.from(BLOWFISH_BOXES_BASE64, 'base64');
  if (raw.length !== BLOWFISH_BOX_WORDS * 4) throw new Error('Invalid ACE Blowfish table');
  const boxes = new Uint32Array(BLOWFISH_BOX_WORDS);
  for (let i = 0; i < boxes.length; i++) boxes[i] = raw.readUInt32LE(i * 4);
  return boxes;
}

const BLOWFISH_BOXES = loadBlowfishBoxes();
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

/** The single SHA-1 compression ACE uses to turn up to 50 password bytes into the 160-bit Blowfish key. */
export function deriveAceBlowfishKey(password: Buffer): Uint32Array {
  const pwd = password.length > MAX_PASSWORD_BYTES ? password.subarray(0, MAX_PASSWORD_BYTES) : password;
  const block = Buffer.alloc(SHA1_PADDING_BYTES);
  pwd.copy(block, 0);
  block[pwd.length] = 0x80;
  const schedule = new Array<number>(SHA1_SCHEDULE_UINTS).fill(0);
  for (let i = 0; i < SHA1_BLOCK_UINTS; i++) schedule[i] = block.readUInt32LE(i * 4);
  schedule[SHA1_BLOCK_UINTS] = (pwd.length << 3) >>> 0;
  for (let i = SHA1_BLOCK_UINTS + 1; i < SHA1_SCHEDULE_UINTS; i++) {
    schedule[i] = (schedule[i - 16] ^ schedule[i - 14] ^ schedule[i - 8] ^ schedule[i - 3]) >>> 0;
  }
  let a = SHA1_A;
  let b = SHA1_B;
  let c = SHA1_C;
  let d = SHA1_D;
  let e = SHA1_E;
  for (let i = 0; i < 20; i++) {
    const f = ((b & c) | (~b & d)) >>> 0;
    const next = add32(add32(add32(add32(rot32(a, 5), f), e), schedule[i]), SHA1_ROUND1);
    e = d;
    d = c;
    c = rot32(b, 30);
    b = a;
    a = next;
  }
  for (let i = 20; i < 40; i++) {
    const f = (b ^ c ^ d) >>> 0;
    const next = add32(add32(add32(add32(rot32(a, 5), f), e), schedule[i]), SHA1_ROUND2);
    e = d;
    d = c;
    c = rot32(b, 30);
    b = a;
    a = next;
  }
  for (let i = 40; i < 60; i++) {
    const f = ((b & c) | (b & d) | (c & d)) >>> 0;
    const next = add32(add32(add32(add32(rot32(a, 5), f), e), schedule[i]), SHA1_ROUND3);
    e = d;
    d = c;
    c = rot32(b, 30);
    b = a;
    a = next;
  }
  for (let i = 60; i < 80; i++) {
    const f = (b ^ c ^ d) >>> 0;
    const next = add32(add32(add32(add32(rot32(a, 5), f), e), schedule[i]), SHA1_ROUND4);
    e = d;
    d = c;
    c = rot32(b, 30);
    b = a;
    a = next;
  }
  return Uint32Array.from([
    add32(a, SHA1_A),
    add32(b, SHA1_B),
    add32(c, SHA1_C),
    add32(d, SHA1_D),
    add32(e, SHA1_E),
  ]);
}

export class AceBlowfish {
  private readonly p = new Uint32Array(BLOWFISH_P_WORDS);
  private readonly s: [Uint32Array, Uint32Array, Uint32Array, Uint32Array] = [
    new Uint32Array(BLOWFISH_S_WORDS),
    new Uint32Array(BLOWFISH_S_WORDS),
    new Uint32Array(BLOWFISH_S_WORDS),
    new Uint32Array(BLOWFISH_S_WORDS),
  ];
  private lastCl = 0;
  private lastCr = 0;

  constructor(password: Buffer) {
    const key = deriveAceBlowfishKey(password);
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

  /** Decrypts complete blocks in CBC mode, carrying the last ciphertext block to the next call. */
  decrypt(data: Buffer): Buffer {
    if (data.length % BLOWFISH_BLOCK_BYTES !== 0) {
      throw new CorruptStreamError('Invalid ACE archive: truncated ciphertext block');
    }
    const output = Buffer.allocUnsafe(data.length);
    const p = this.p;
    const s0 = this.s[0];
    const s1 = this.s[1];
    const s2 = this.s[2];
    const s3 = this.s[3];
    let lastCl = this.lastCl;
    let lastCr = this.lastCr;

    for (let offset = 0; offset < data.length; offset += BLOWFISH_BLOCK_BYTES) {
      const cipherLeft = data.readUInt32LE(offset);
      const cipherRight = data.readUInt32LE(offset + 4);
      let l = cipherLeft;
      let r = cipherRight;
      for (let i = 16; i > 0; i -= 2) {
        l = (l ^ p[i + 1]) >>> 0;
        r = (r ^ (((((s0[l >>> 24] + s1[(l >>> 16) & 0xff]) >>> 0) ^ s2[(l >>> 8) & 0xff]) + s3[l & 0xff]) >>> 0)) >>> 0;
        r = (r ^ p[i]) >>> 0;
        l = (l ^ (((((s0[r >>> 24] + s1[(r >>> 16) & 0xff]) >>> 0) ^ s2[(r >>> 8) & 0xff]) + s3[r & 0xff]) >>> 0)) >>> 0;
      }
      const plainLeft = (r ^ p[0]) >>> 0;
      const plainRight = (l ^ p[1]) >>> 0;
      output.writeUInt32LE((plainLeft ^ lastCl) >>> 0, offset);
      output.writeUInt32LE((plainRight ^ lastCr) >>> 0, offset + 4);
      lastCl = cipherLeft;
      lastCr = cipherRight;
    }

    this.lastCl = lastCl;
    this.lastCr = lastCr;
    return output;
  }
}
