import type { PdfUpdateBase } from './pdf-document';

/** An object an incremental update defines: a new number, or an existing number and generation that it replaces. */
export interface PdfObjectDefinition {
  num: number;
  gen: number;
  /** The object's value as PDF text, a stream included. */
  body: string;
}

const XREF_ENTRY_WIDTH_BYTES = 9;
const TWO_POW_32 = 0x1_0000_0000;

function writeXrefStreamUpdate(pdf: Buffer, base: PdfUpdateBase, objects: PdfObjectDefinition[]): Buffer {
  const offsetBase = base.headerOffset ?? 0;
  let bodyText = '\n';
  const defined = new Map<number, { num: number; gen: number; at: number }>();
  let maxNum = base.nextObjectNumber - 1;
  for (const { num, gen, body } of objects) {
    defined.set(num, { num, gen, at: pdf.length + bodyText.length - offsetBase });
    if (num > maxNum) maxNum = num;
    bodyText += `${num} ${gen} obj\n${body}\nendobj\n`;
  }
  const xrefObjNum = maxNum + 1;
  const xrefRelAt = pdf.length + bodyText.length - offsetBase;
  defined.set(xrefObjNum, { num: xrefObjNum, gen: 0, at: xrefRelAt });

  const sorted = [...defined.values()].sort((a, b) => a.num - b.num);
  const indexPairs: number[] = [];
  const streamBytes = Buffer.alloc(sorted.length * XREF_ENTRY_WIDTH_BYTES);
  let runStart = -1;
  let runCount = 0;

  for (let i = 0; i < sorted.length; i++) {
    const { num, gen, at } = sorted[i];
    if (runStart < 0) {
      runStart = num;
      runCount = 1;
    } else if (num === runStart + runCount) {
      runCount++;
    } else {
      indexPairs.push(runStart, runCount);
      runStart = num;
      runCount = 1;
    }
    const pos = i * XREF_ENTRY_WIDTH_BYTES;
    streamBytes[pos] = 1;
    streamBytes.writeUInt16BE(Math.floor(at / TWO_POW_32), pos + 1);
    streamBytes.writeUInt32BE(at >>> 0, pos + 3);
    streamBytes.writeUInt16BE(gen & 0xffff, pos + 7);
  }
  if (runStart >= 0) indexPairs.push(runStart, runCount);

  const xrefHeader =
    `${xrefObjNum} 0 obj\n` +
    `<< /Type /XRef /Size ${xrefObjNum + 1} /Root ${base.root.num} ${base.root.gen} R /Prev ${base.previousXref} ` +
    `/W [1 6 2] /Index [${indexPairs.join(' ')}] /Length ${streamBytes.length} >>\nstream\n`;
  const xrefFooter = `\nendstream\nendobj\nstartxref\n${xrefRelAt}\n%%EOF\n`;

  return Buffer.concat([
    pdf,
    Buffer.from(bodyText + xrefHeader, 'latin1'),
    streamBytes,
    Buffer.from(xrefFooter, 'latin1'),
  ]);
}

/**
 * `pdf` followed by an incremental update (ISO 32000-1 section 7.5.6) that defines `objects`: each object, a cross-reference
 * section for them (matching either a classic table or a PDF 1.5+ cross-reference stream), and a trailer whose /Prev is the
 * file's last section. A reader then takes these definitions over the file's own; the same bytes when there is nothing to define.
 */
export function withIncrementalUpdate(pdf: Buffer, base: PdfUpdateBase, objects: PdfObjectDefinition[]): Buffer {
  if (objects.length === 0) return pdf;
  if (base.xrefKind === 'stream') return writeXrefStreamUpdate(pdf, base, objects);

  const offsetBase = base.headerOffset ?? 0;
  let out = '\n';
  const defined: Array<{ num: number; gen: number; at: number }> = [];
  for (const { num, gen, body } of objects) {
    defined.push({ num, gen, at: pdf.length + out.length - offsetBase });
    out += `${num} ${gen} obj\n${body}\nendobj\n`;
  }
  const xrefAt = pdf.length + out.length - offsetBase;
  out += 'xref\n0 1\n0000000000 65535 f \n';
  for (const { num, gen, at } of defined.sort((a, b) => a.num - b.num)) {
    out += `${num} 1\n${String(at).padStart(10, '0')} ${String(gen).padStart(5, '0')} n \n`;
  }
  let size = base.nextObjectNumber;
  for (const { num } of objects) size = Math.max(size, num + 1);
  out += `trailer\n<< /Size ${size} /Root ${base.root.num} ${base.root.gen} R /Prev ${base.previousXref} >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return Buffer.concat([pdf, Buffer.from(out, 'latin1')]);
}
