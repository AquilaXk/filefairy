/**
 * Builds a minimal valid cmap-less, post-less SFNT (`head`, `hhea`, `maxp`, `hmtx`) whose advance widths
 * in 1/1000 em equal `widths`. Used to verify width-matching and fail-closed rejection in `symbolOrderTexts`.
 */
export function syntheticSfnt(widths: readonly number[], unitsPerEm = 1000): Buffer {
  const head = Buffer.alloc(54);
  head.writeUInt32BE(0x00010000, 0);
  head.writeUInt16BE(unitsPerEm, 18);
  const hhea = Buffer.alloc(36);
  hhea.writeUInt32BE(0x00010000, 0);
  hhea.writeUInt16BE(widths.length, 34);
  const maxp = Buffer.alloc(6);
  maxp.writeUInt32BE(0x00005000, 0);
  maxp.writeUInt16BE(widths.length, 4);
  const hmtx = Buffer.alloc(widths.length * 4);
  for (let gid = 0; gid < widths.length; gid++) {
    hmtx.writeUInt16BE(Math.round((widths[gid] * unitsPerEm) / 1000), gid * 4);
  }
  const tables: ReadonlyArray<readonly [string, Buffer]> = [
    ['head', head],
    ['hhea', hhea],
    ['hmtx', hmtx],
    ['maxp', maxp],
  ];
  const headerLen = 12 + tables.length * 16;
  const paddedLen = (n: number): number => (n + 3) & ~3;
  const totalLen = headerLen + tables.reduce((sum, [, buf]) => sum + paddedLen(buf.length), 0);
  const out = Buffer.alloc(totalLen);
  out.writeUInt32BE(0x00010000, 0);
  out.writeUInt16BE(tables.length, 4);
  let offset = headerLen;
  tables.forEach(([tag, buf], index) => {
    const rec = 12 + index * 16;
    out.write(tag, rec, 'ascii');
    out.writeUInt32BE(offset, rec + 8);
    out.writeUInt32BE(buf.length, rec + 12);
    buf.copy(out, offset);
    offset += paddedLen(buf.length);
  });
  return out;
}
