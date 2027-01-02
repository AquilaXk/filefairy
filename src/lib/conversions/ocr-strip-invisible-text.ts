import zlib from 'node:zlib';
import { PDFArray, PDFDict, PDFName, PDFNull, PDFPage, PDFRawStream, PDFRef } from 'pdf-lib';
import { DecompressionLimitError } from '../types';

/**
 * Strips prior invisible OCR sandwich text blocks (`3 Tr`, ISO 32000-1 §9.3.6 `Neither fill nor
 * stroke text`) from a PDF page's content stream sequence before a fresh OCR text layer is written
 * (`ocrMode: 'redo'` / `'force'`), while keeping every visible text block (`0..2 Tr`), path,
 * clipping operation, XObject image, and graphics state transition intact.
 *
 * Behavioural reference: OCRmyPDF (`ocrmypdf/OCRmyPDF`, `--redo-ocr` invisible text replacement;
 * zero MPL code copied). Content-stream lexical rules follow ISO 32000-1 §7.8.2 (`BT`/`ET`, `q`/`Q`,
 * `Tr`, `Tj`/`TJ`/`'`/`"`, inline images `BI`..`ID`..`EI`, nested literal strings, hex strings).
 */

export const MAX_PAGE_CONTENT_DECOMPRESSED_BYTES = 32 * 1024 * 1024;
const MAX_FORM_XOBJECT_DEPTH = 8;
const MAX_FORM_XOBJECTS_PER_PAGE = 64;
const MAX_FILTER_CHAIN_DEPTH = 4;
const INVISIBLE_RENDER_MODE = 3;
const TEXT_SHOW_OPS = new Set(['Tj', 'TJ', "'", '"']);

interface StreamSlot {
  ref: PDFRef | null;
  stream: PDFRawStream;
  decoded: Uint8Array;
}

interface LexToken {
  kind: 'op' | 'num' | 'other';
  value: string;
  numValue: number;
  start: number;
  end: number;
}

function isWhitespace(b: number): boolean {
  return b === 0 || b === 9 || b === 10 || b === 12 || b === 13 || b === 32;
}

function isDelimiter(b: number): boolean {
  return (
    b === 0x28 || b === 0x29 || b === 0x3c || b === 0x3e || b === 0x5b ||
    b === 0x5d || b === 0x7b || b === 0x7d || b === 0x2f || b === 0x25
  );
}

function skipParenString(bytes: Uint8Array, from: number): number {
  let depth = 1;
  let i = from;
  while (i < bytes.length && depth > 0) {
    const b = bytes[i];
    if (b === 0x5c) i += 2;
    else {
      if (b === 0x28) depth++;
      else if (b === 0x29) depth--;
      i++;
    }
  }
  return i;
}

function skipInlineImageData(bytes: Uint8Array, from: number): number {
  for (let i = from; i + 1 < bytes.length; i++) {
    const isEi = bytes[i] === 0x45 && bytes[i + 1] === 0x49 && i > from && isWhitespace(bytes[i - 1]);
    if (isEi && (i + 2 >= bytes.length || isWhitespace(bytes[i + 2]) || isDelimiter(bytes[i + 2]))) {
      return i + 2;
    }
  }
  return bytes.length;
}

function readNextToken(bytes: Buffer, start: number): LexToken | null {
  let i = start;
  while (i < bytes.length) {
    if (isWhitespace(bytes[i])) {
      i++;
      continue;
    }
    if (bytes[i] === 0x25) {
      while (i < bytes.length && bytes[i] !== 10 && bytes[i] !== 13) i++;
      continue;
    }
    break;
  }
  if (i >= bytes.length) return null;
  const b = bytes[i];
  if (b === 0x28) return { kind: 'other', value: '(', numValue: NaN, start: i, end: skipParenString(bytes, i + 1) };
  if (b === 0x3c && bytes[i + 1] !== 0x3c) {
    let end = i + 1;
    while (end < bytes.length && bytes[end] !== 0x3e) end++;
    return { kind: 'other', value: '<', numValue: NaN, start: i, end: Math.min(bytes.length, end + 1) };
  }
  if (b === 0x2f) {
    let end = i + 1;
    while (end < bytes.length && !isWhitespace(bytes[end]) && !isDelimiter(bytes[end])) end++;
    return { kind: 'other', value: '/', numValue: NaN, start: i, end };
  }
  if (isDelimiter(b)) {
    const pair = (b === 0x3c || b === 0x3e) && bytes[i + 1] === b ? 2 : 1;
    return { kind: 'other', value: String.fromCharCode(b), numValue: NaN, start: i, end: i + pair };
  }
  let end = i;
  while (end < bytes.length && !isWhitespace(bytes[end]) && !isDelimiter(bytes[end])) end++;
  const word = bytes.toString('latin1', i, end);
  if (word === 'ID') {
    return { kind: 'op', value: 'ID', numValue: NaN, start: i, end: skipInlineImageData(bytes, end + 1) };
  }
  const parsed = /^[-+]?(?:\d+\.?\d*|\.\d+)$/.test(word) ? Number(word) : NaN;
  if (Number.isFinite(parsed)) {
    return { kind: 'num', value: word, numValue: parsed, start: i, end };
  }
  return { kind: 'op', value: word, numValue: NaN, start: i, end };
}

interface GraphicsState {
  tr: number;
  stack: number[];
}

function applyNonTextOp(tok: LexToken, prevNum: number, gs: GraphicsState): void {
  if (tok.value === 'q') gs.stack.push(gs.tr);
  else if (tok.value === 'Q' && gs.stack.length > 0) gs.tr = gs.stack.pop() as number;
  else if (tok.value === 'Tr' && Number.isFinite(prevNum)) gs.tr = prevNum;
}

interface ScannedBtBlock {
  endOffset: number;
  hadTextShow: boolean;
  hadVisibleText: boolean;
  endTr: number;
}

function scanBtBlock(bytes: Buffer, afterBt: number, startTr: number): ScannedBtBlock | null {
  let cursor = afterBt;
  let tr = startTr;
  const localStack: number[] = [];
  let prevNum = NaN;
  let hadTextShow = false;
  let hadVisibleText = false;
  for (;;) {
    const tok = readNextToken(bytes, cursor);
    if (!tok) return null; // Unclosed BT across stream boundary: keep stream untouched.
    cursor = tok.end;
    if (tok.kind === 'num') {
      prevNum = tok.numValue;
      continue;
    }
    if (tok.kind === 'op') {
      if (tok.value === 'ET') return { endOffset: tok.end, hadTextShow, hadVisibleText, endTr: tr };
      if (tok.value === 'q') localStack.push(tr);
      else if (tok.value === 'Q' && localStack.length > 0) tr = localStack.pop() as number;
      else if (tok.value === 'Tr' && Number.isFinite(prevNum)) tr = prevNum;
      else if (TEXT_SHOW_OPS.has(tok.value)) {
        hadTextShow = true;
        if (tr !== INVISIBLE_RENDER_MODE) hadVisibleText = true;
      }
    }
    prevNum = NaN;
  }
}

export interface StrippedStreamResult {
  bytes: Uint8Array;
  strippedInvisibleBlocks: number;
  visibleTextBlocks: number;
}

/** Strips `BT ... ET` blocks whose text-showing operators all execute under `3 Tr` from `bytes`. */
export function stripInvisibleTextBlocks(bytes: Uint8Array, gs: GraphicsState = { tr: 0, stack: [] }): StrippedStreamResult {
  const view = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const chunks: Uint8Array[] = [];
  let copyFrom = 0;
  let cursor = 0;
  let prevNum = NaN;
  let strippedInvisibleBlocks = 0;
  let visibleTextBlocks = 0;

  for (;;) {
    const tok = readNextToken(view, cursor);
    if (!tok) break;
    if (tok.kind === 'num') {
      prevNum = tok.numValue;
      cursor = tok.end;
      continue;
    }
    if (tok.kind === 'op' && tok.value === 'BT') {
      const entryTr = gs.tr;
      const bt = scanBtBlock(view, tok.end, entryTr);
      if (!bt) break;
      gs.tr = bt.endTr;
      if (bt.hadVisibleText) visibleTextBlocks++;
      if (bt.hadTextShow && !bt.hadVisibleText) {
        chunks.push(bytes.subarray(copyFrom, tok.start));
        if (bt.endTr !== entryTr) {
          chunks.push(Buffer.from(` ${bt.endTr} Tr `, 'latin1'));
        } else {
          chunks.push(Buffer.from(' ', 'latin1'));
        }
        copyFrom = bt.endOffset;
        strippedInvisibleBlocks++;
      }
      cursor = bt.endOffset;
      prevNum = NaN;
      continue;
    }
    if (tok.kind === 'op') applyNonTextOp(tok, prevNum, gs);
    prevNum = NaN;
    cursor = tok.end;
  }

  if (strippedInvisibleBlocks === 0) {
    return { bytes, strippedInvisibleBlocks: 0, visibleTextBlocks };
  }
  chunks.push(bytes.subarray(copyFrom));
  return { bytes: Buffer.concat(chunks), strippedInvisibleBlocks, visibleTextBlocks };
}

function hasNonEmptyDecodeParms(ctx: PDFPage['doc']['context'], stream: PDFRawStream): boolean {
  const raw = stream.dict.get(PDFName.of('DecodeParms'));
  if (raw === undefined) return false;
  const resolved = raw instanceof PDFRef ? ctx.lookup(raw) : raw;
  if (resolved === PDFNull) return false;
  if (resolved instanceof PDFDict) return resolved.entries().length > 0;
  if (resolved instanceof PDFArray) {
    for (let i = 0; i < resolved.size(); i++) {
      const entry = resolved.get(i);
      const item = entry instanceof PDFRef ? ctx.lookup(entry) : entry;
      if (item === PDFNull) continue;
      if (item instanceof PDFDict && item.entries().length === 0) continue;
      return true;
    }
    return false;
  }
  return true;
}

function readFilterChain(ctx: PDFPage['doc']['context'], filterObj: unknown): string[] | null {
  const resolved = filterObj instanceof PDFRef ? ctx.lookup(filterObj) : filterObj;
  if (resolved instanceof PDFName) return [resolved.decodeText()];
  if (resolved instanceof PDFArray) {
    if (resolved.size() === 0 || resolved.size() > MAX_FILTER_CHAIN_DEPTH) return null;
    const names: string[] = [];
    for (let i = 0; i < resolved.size(); i++) {
      const item = resolved.get(i);
      const entry = item instanceof PDFRef ? ctx.lookup(item) : item;
      if (!(entry instanceof PDFName)) return null;
      names.push(entry.decodeText());
    }
    return names;
  }
  return null;
}

function hexNibble(byte: number): number {
  if (byte >= 0x30 && byte <= 0x39) return byte - 0x30;
  if (byte >= 0x41 && byte <= 0x46) return byte - 0x37;
  if (byte >= 0x61 && byte <= 0x66) return byte - 0x57;
  return -1;
}

/** Clean-room ISO 32000-1 §7.4.2 ASCIIHexDecode with Fail-Closed output ceiling. */
export function decodeAsciiHexStream(input: Uint8Array, maxOutputBytes: number): Uint8Array | null {
  const out: number[] = [];
  let hi = -1;
  for (let i = 0; i < input.length; i++) {
    const b = input[i];
    if (isWhitespace(b)) continue;
    if (b === 0x3e) break; // '>' EOD
    const nib = hexNibble(b);
    if (nib < 0) return null;
    if (hi < 0) {
      hi = nib;
    } else {
      if (out.length >= maxOutputBytes) {
        throw new DecompressionLimitError('PDF ASCIIHexDecode content stream exceeds the 32 MiB decompression budget.');
      }
      out.push((hi << 4) | nib);
      hi = -1;
    }
  }
  if (hi >= 0) {
    if (out.length >= maxOutputBytes) {
      throw new DecompressionLimitError('PDF ASCIIHexDecode content stream exceeds the 32 MiB decompression budget.');
    }
    out.push(hi << 4);
  }
  return Uint8Array.from(out);
}

/** Clean-room ISO 32000-1 §7.4.3 ASCII85Decode with Fail-Closed output ceiling. */
export function decodeAscii85Stream(input: Uint8Array, maxOutputBytes: number): Uint8Array | null {
  const out: number[] = [];
  let tuple = 0;
  let count = 0;
  for (let i = 0; i < input.length; i++) {
    const b = input[i];
    if (isWhitespace(b)) continue;
    if (b === 0x7e) {
      // '~>' EOD marker (ignore whitespace only? ISO 32000-1 requires immediate '>').
      if (i + 1 < input.length && input[i + 1] === 0x3e) break;
      return null;
    }
    if (b === 0x7a) {
      if (count !== 0) return null;
      if (out.length + 4 > maxOutputBytes) {
        throw new DecompressionLimitError('PDF ASCII85Decode content stream exceeds the 32 MiB decompression budget.');
      }
      out.push(0, 0, 0, 0);
      continue;
    }
    if (b < 0x21 || b > 0x75) return null;
    tuple = tuple * 85 + (b - 0x21);
    count++;
    if (count === 5) {
      if (tuple > 0xffff_ffff) return null;
      if (out.length + 4 > maxOutputBytes) {
        throw new DecompressionLimitError('PDF ASCII85Decode content stream exceeds the 32 MiB decompression budget.');
      }
      out.push((tuple >>> 24) & 0xff, (tuple >>> 16) & 0xff, (tuple >>> 8) & 0xff, tuple & 0xff);
      tuple = 0;
      count = 0;
    }
  }
  if (count === 1) return null;
  if (count > 1) {
    for (let pad = count; pad < 5; pad++) tuple = tuple * 85 + 84;
    if (tuple > 0xffff_ffff) return null;
    const emit = count - 1;
    if (out.length + emit > maxOutputBytes) {
      throw new DecompressionLimitError('PDF ASCII85Decode content stream exceeds the 32 MiB decompression budget.');
    }
    for (let shift = 24, n = 0; n < emit; shift -= 8, n++) {
      out.push((tuple >>> shift) & 0xff);
    }
  }
  return Uint8Array.from(out);
}

function applyStreamFilter(filterName: string, input: Uint8Array, maxOutputBytes: number): Uint8Array | null {
  if (filterName === 'FlateDecode' || filterName === 'Fl') {
    try {
      return zlib.inflateSync(input, { maxOutputLength: maxOutputBytes });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ERR_BUFFER_TOO_LARGE') {
        throw new DecompressionLimitError('PDF FlateDecode content stream exceeds the 32 MiB decompression budget.');
      }
      return null;
    }
  }
  if (filterName === 'ASCII85Decode' || filterName === 'A85') {
    return decodeAscii85Stream(input, maxOutputBytes);
  }
  if (filterName === 'ASCIIHexDecode' || filterName === 'AHx') {
    return decodeAsciiHexStream(input, maxOutputBytes);
  }
  return null;
}

function decodeContentStream(ctx: PDFPage['doc']['context'], stream: PDFRawStream, budgetRemaining: number): Uint8Array | null {
  if (hasNonEmptyDecodeParms(ctx, stream)) return null;
  const filterObj = stream.dict.get(PDFName.of('Filter'));
  const raw = stream.getContents();
  if (filterObj === undefined) {
    if (raw.byteLength > budgetRemaining) {
      throw new DecompressionLimitError('PDF content stream exceeds the 32 MiB decompression budget.');
    }
    return raw;
  }
  const chain = readFilterChain(ctx, filterObj);
  if (!chain) return null;
  let current: Uint8Array = raw;
  for (const filterName of chain) {
    const next = applyStreamFilter(filterName, current, budgetRemaining);
    if (next === null) return null;
    current = next;
  }
  return current;
}

interface BudgetState {
  remaining: number;
}

function collectPageStreamSlots(page: PDFPage, budget: BudgetState): StreamSlot[] | null {
  const contents = page.node.get(PDFName.of('Contents'));
  if (!contents) return [];
  const ctx = page.doc.context;
  const refsAndObjs: Array<{ ref: PDFRef | null; obj: unknown }> = [];
  if (contents instanceof PDFRef) {
    const looked = ctx.lookup(contents);
    if (looked instanceof PDFArray) {
      for (let i = 0; i < looked.size(); i++) {
        const item = looked.get(i);
        refsAndObjs.push({ ref: item instanceof PDFRef ? item : null, obj: item instanceof PDFRef ? ctx.lookup(item) : item });
      }
    } else {
      refsAndObjs.push({ ref: contents, obj: looked });
    }
  } else if (contents instanceof PDFArray) {
    for (let i = 0; i < contents.size(); i++) {
      const item = contents.get(i);
      refsAndObjs.push({ ref: item instanceof PDFRef ? item : null, obj: item instanceof PDFRef ? ctx.lookup(item) : item });
    }
  } else {
    refsAndObjs.push({ ref: null, obj: contents });
  }

  const slots: StreamSlot[] = [];
  for (const { ref, obj } of refsAndObjs) {
    if (!(obj instanceof PDFRawStream) || !(obj.dict instanceof PDFDict)) return null;
    const decoded = decodeContentStream(ctx, obj, budget.remaining);
    if (decoded === null) return null;
    budget.remaining -= decoded.byteLength;
    slots.push({ ref, stream: obj, decoded });
  }
  return slots;
}

function lookupDict(ctx: PDFPage['doc']['context'], value: unknown): PDFDict | null {
  const resolved = value instanceof PDFRef ? ctx.lookup(value) : value;
  return resolved instanceof PDFDict ? resolved : null;
}

function isFormXObject(stream: PDFRawStream): boolean {
  const subtype = stream.dict.get(PDFName.of('Subtype'));
  return subtype instanceof PDFName && subtype.decodeText() === 'Form';
}

function replaceFormStreamBytes(page: PDFPage, ref: PDFRef, original: PDFRawStream, updatedBytes: Uint8Array): void {
  const ctx = page.doc.context;
  const compressed = zlib.deflateSync(updatedBytes);
  const clonedDict = original.dict.clone(ctx);
  clonedDict.set(PDFName.of('Filter'), PDFName.of('FlateDecode'));
  clonedDict.delete(PDFName.of('DecodeParms'));
  clonedDict.set(PDFName.of('Length'), ctx.obj(compressed.byteLength));
  ctx.assign(ref, PDFRawStream.of(clonedDict, compressed));
}

interface FormTraversalState {
  budget: BudgetState;
  visited: Set<PDFRef>;
  count: number;
  mutate: boolean;
  totalStripped: number;
  totalVisible: number;
}

function processFormXObjects(
  page: PDFPage,
  resourcesObj: unknown,
  depth: number,
  state: FormTraversalState
): void {
  if (depth >= MAX_FORM_XOBJECT_DEPTH || state.count >= MAX_FORM_XOBJECTS_PER_PAGE) return;
  const ctx = page.doc.context;
  const resources = lookupDict(ctx, resourcesObj);
  if (!resources) return;
  const xObjects = lookupDict(ctx, resources.get(PDFName.of('XObject')));
  if (!xObjects) return;

  for (const [, entryValue] of xObjects.entries()) {
    if (state.count >= MAX_FORM_XOBJECTS_PER_PAGE) break;
    const ref = entryValue instanceof PDFRef ? entryValue : null;
    if (ref && state.visited.has(ref)) continue;
    const obj = ref ? ctx.lookup(ref) : entryValue;
    if (!(obj instanceof PDFRawStream) || !(obj.dict instanceof PDFDict) || !isFormXObject(obj)) continue;
    if (ref) state.visited.add(ref);
    state.count++;

    const decoded = decodeContentStream(ctx, obj, state.budget.remaining);
    if (decoded !== null) {
      state.budget.remaining -= decoded.byteLength;
      // ISO 32000-1 §8.10.1: Form XObjects execute inside an isolated graphics state.
      const res = stripInvisibleTextBlocks(decoded, { tr: 0, stack: [] });
      state.totalStripped += res.strippedInvisibleBlocks;
      state.totalVisible += res.visibleTextBlocks;
      if (state.mutate && res.strippedInvisibleBlocks > 0 && ref) {
        replaceFormStreamBytes(page, ref, obj, res.bytes);
      }
    }
    const nestedResources = obj.dict.get(PDFName.of('Resources'));
    if (nestedResources !== undefined) {
      processFormXObjects(page, nestedResources, depth + 1, state);
    }
  }
}

export interface PageInvisibleTextSummary {
  strippedInvisibleBlocks: number;
  visibleTextBlocks: number;
}

function joinPageContentSlots(slots: readonly StreamSlot[]): Uint8Array {
  if (slots.length === 1) return slots[0].decoded;
  const separator = Buffer.from('\n', 'latin1');
  const parts: Uint8Array[] = [];
  let totalBytes = 0;
  for (let i = 0; i < slots.length; i++) {
    if (i > 0) {
      parts.push(separator);
      totalBytes += 1;
    }
    parts.push(slots[i].decoded);
    totalBytes += slots[i].decoded.byteLength;
  }
  if (totalBytes > MAX_PAGE_CONTENT_DECOMPRESSED_BYTES) {
    throw new DecompressionLimitError('Joined PDF content streams exceed the 32 MiB decompression budget.');
  }
  return Buffer.concat(parts, totalBytes);
}

function processPageInvisibleText(page: PDFPage, mutate: boolean): PageInvisibleTextSummary {
  const budget: BudgetState = { remaining: MAX_PAGE_CONTENT_DECOMPRESSED_BYTES };
  const slots = collectPageStreamSlots(page, budget);
  let totalStripped = 0;
  let totalVisible = 0;
  if (slots && slots.length > 0) {
    // ISO 32000-1 §7.7.3.3: a page's /Contents array is a single logical stream with implicit whitespace
    // between entries; joining before scanning ensures BT..ET blocks spanning two streams are never missed.
    const combined = joinPageContentSlots(slots);
    const res = stripInvisibleTextBlocks(combined, { tr: 0, stack: [] });
    totalStripped += res.strippedInvisibleBlocks;
    totalVisible += res.visibleTextBlocks;
    if (mutate && res.strippedInvisibleBlocks > 0) {
      const updated = page.doc.context.flateStream(res.bytes);
      if (slots.length === 1 && slots[0].ref) {
        page.doc.context.assign(slots[0].ref, updated);
      } else {
        page.node.set(PDFName.of('Contents'), page.doc.context.register(updated));
      }
    }
  }
  const formState: FormTraversalState = {
    budget,
    visited: new Set<PDFRef>(),
    count: 0,
    mutate,
    totalStripped: 0,
    totalVisible: 0,
  };
  processFormXObjects(page, page.node.get(PDFName.of('Resources')), 0, formState);
  return {
    strippedInvisibleBlocks: totalStripped + formState.totalStripped,
    visibleTextBlocks: totalVisible + formState.totalVisible,
  };
}

/**
 * Non-mutating inspection of `page` content streams and Form XObjects: counts invisible (`3 Tr`)
 * and visible (`0..2 Tr`) text blocks without modifying the PDF.
 */
export function inspectPageTextRenderModes(page: PDFPage): { invisibleTextBlocks: number; visibleTextBlocks: number } {
  const summary = processPageInvisibleText(page, false);
  return {
    invisibleTextBlocks: summary.strippedInvisibleBlocks,
    visibleTextBlocks: summary.visibleTextBlocks,
  };
}

/**
 * Strips prior `3 Tr` invisible OCR text objects from `page` content streams and Form XObjects in
 * place and reports how many invisible vs visible (`0..2 Tr`) text blocks were encountered.
 */
export function stripPageInvisibleOcrText(page: PDFPage): PageInvisibleTextSummary {
  return processPageInvisibleText(page, true);
}
