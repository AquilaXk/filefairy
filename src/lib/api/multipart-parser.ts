import { PassThrough, Writable } from 'node:stream';

/**
 * Clean-room RFC 7578 / RFC 2046 streaming `multipart/form-data` parser implemented as a Node.js
 * `Writable` stream with true downstream backpressure on file streams and strict header/part/field bounds.
 */

export interface MultipartParserLimits {
  fieldNameSize?: number;
  fieldSize?: number;
  fields?: number;
  files?: number;
  parts?: number;
  headerPairs?: number;
}

export interface MultipartParserOptions {
  contentType: string;
  limits?: MultipartParserLimits;
}

export interface MultipartFileStream extends PassThrough {
  truncated: boolean;
}

const DEFAULT_MAX_FIELD_NAME_BYTES = 256;
const DEFAULT_MAX_FIELD_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_FIELDS = 128;
const DEFAULT_MAX_FILES = 128;
const DEFAULT_MAX_PARTS = 256;
const DEFAULT_MAX_HEADER_PAIRS = 128;
const MAX_HEADER_BLOCK_BYTES = 64 * 1024;
const MAX_PREAMBLE_BYTES = 64 * 1024;
const MAX_BOUNDARY_BYTES = 70;
const MAX_BOUNDARY_LWSP_BYTES = 1024;

const CRLF = Buffer.from('\r\n');
const HEADER_END = Buffer.from('\r\n\r\n');

function readQuotedHeaderParam(text: string, start: number): { value: string; nextPos: number; closed: boolean } {
  let value = '';
  let pos = start + 1;
  while (pos < text.length) {
    const ch = text[pos];
    if (ch === '\\' && pos + 1 < text.length) {
      value += text[pos + 1];
      pos += 2;
      continue;
    }
    if (ch === '"') {
      return { value, nextPos: pos + 1, closed: true };
    }
    value += ch;
    pos += 1;
  }
  return { value, nextPos: text.length, closed: false };
}

/**
 * The key of the parameter that starts at or after `pos`, and where its value starts: separators and parameters without `=` are
 * skipped, and `;` and `=` are found in one forward scan, so a header is read once whatever it holds. Null when no `=` is left.
 */
function nextParamKey(text: string, pos: number): { key: string; valueStart: number } | null {
  const len = text.length;
  let at = pos;
  for (;;) {
    while (at < len && (text[at] === ';' || text[at] === ' ' || text[at] === '\t')) at += 1;
    let end = at;
    while (end < len && text[end] !== ';' && text[end] !== '=') end += 1;
    if (end >= len) return null;
    if (text[end] === ';') {
      at = end + 1;
      continue;
    }
    let valueStart = end + 1;
    while (valueStart < len && (text[valueStart] === ' ' || text[valueStart] === '\t')) valueStart += 1;
    return { key: text.slice(at, end).trim().toLowerCase(), valueStart };
  }
}

/**
 * Iterates `;`-separated RFC 7230 parameters starting at `start` in linear time.
 * Quoted-string parsing activates only when `"` is the first non-whitespace byte after `=`.
 * Returning `true` from `visitor` stops scanning early.
 */
export function forEachHeaderParam(
  text: string,
  start: number,
  visitor: (key: string, value: string, closed: boolean) => boolean | void
): void {
  let pos = start;
  const len = text.length;
  while (pos < len) {
    const param = nextParamKey(text, pos);
    if (param === null) break;
    const { key } = param;
    pos = param.valueStart;

    if (pos < len && text[pos] === '"') {
      const quoted = readQuotedHeaderParam(text, pos);
      if (visitor(key, quoted.value, quoted.closed) === true || !quoted.closed) return;
      const endSemi = text.indexOf(';', quoted.nextPos);
      pos = endSemi >= 0 ? endSemi + 1 : len;
    } else {
      let end = pos;
      while (end < len && text[end] !== ';' && text[end] !== ' ' && text[end] !== '\t') end += 1;
      if (visitor(key, text.slice(pos, end), true) === true) return;
      const endSemi = text.indexOf(';', end);
      pos = endSemi >= 0 ? endSemi + 1 : len;
    }
  }
}

function extractBoundary(contentType: string): string {
  const firstSemi = contentType.indexOf(';');
  const mediaType = (firstSemi >= 0 ? contentType.slice(0, firstSemi) : contentType).trim().toLowerCase();
  if (mediaType !== 'multipart/form-data') {
    throw new TypeError('Unsupported content type: expected multipart/form-data.');
  }
  let boundary: string | undefined;
  if (firstSemi >= 0) {
    forEachHeaderParam(contentType, firstSemi + 1, (key, value, closed) => {
      if (key !== 'boundary') return false;
      if (!closed) return true;
      boundary = value.trim();
      return true;
    });
  }
  if (boundary === undefined) {
    throw new TypeError('Multipart: Boundary not found.');
  }
  if (boundary.length === 0 || boundary.length > MAX_BOUNDARY_BYTES) {
    throw new TypeError('Multipart: Boundary is empty or exceeds RFC 2046 limit.');
  }
  return boundary;
}

/**
 * Checks whether bytes immediately following a candidate `--<boundary>` form a valid RFC 2046
 * delimiter terminator (`--` for close-delimiter, or bounded horizontal LWSP followed by `\r\n`).
 */
function inspectBoundarySuffix(buf: Buffer, afterPos: number, eof: boolean): 'match' | 'need-more' | 'false-match' {
  if (afterPos >= buf.length) return eof ? 'false-match' : 'need-more';
  const first = buf[afterPos];
  if (first === 0x2d) {
    if (afterPos + 1 >= buf.length) return eof ? 'false-match' : 'need-more';
    return buf[afterPos + 1] === 0x2d ? 'match' : 'false-match';
  }
  let pos = afterPos;
  while (pos < buf.length && (buf[pos] === 0x20 || buf[pos] === 0x09)) {
    pos += 1;
    if (pos - afterPos > MAX_BOUNDARY_LWSP_BYTES) return 'false-match';
  }
  if (pos >= buf.length) return eof ? 'false-match' : 'need-more';
  if (buf[pos] !== 0x0d) return 'false-match';
  if (pos + 1 >= buf.length) return eof ? 'false-match' : 'need-more';
  return buf[pos + 1] === 0x0a ? 'match' : 'false-match';
}

function decodeRfc5987Value(raw: string): string | undefined {
  const first = raw.indexOf("'");
  if (first < 0) return undefined;
  const second = raw.indexOf("'", first + 1);
  if (second < 0) return undefined;
  const charset = raw.slice(0, first).trim().toLowerCase();
  const encoded = raw.slice(second + 1);
  const bytes: number[] = [];
  for (let i = 0; i < encoded.length; i += 1) {
    if (encoded[i] === '%' && i + 2 < encoded.length && /^[0-9A-Fa-f]{2}$/.test(encoded.slice(i + 1, i + 3))) {
      bytes.push(Number.parseInt(encoded.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(encoded.charCodeAt(i) & 0xff);
    }
  }
  const buf = Buffer.from(bytes);
  return charset === 'iso-8859-1' || charset === 'latin1' ? buf.toString('latin1') : buf.toString('utf-8');
}

interface DispositionInfo {
  name?: string;
  filename?: string;
}

function parseDispositionParams(headerValue: string): DispositionInfo {
  const semi = headerValue.indexOf(';');
  const dispositionType = (semi >= 0 ? headerValue.slice(0, semi) : headerValue).trim().toLowerCase();
  if (dispositionType !== 'form-data') {
    throw new TypeError('Multipart part Content-Disposition must be form-data.');
  }
  const paramsText = semi >= 0 ? headerValue.slice(semi + 1) : '';
  const info: DispositionInfo = {};
  let filenameStar: string | undefined;

  let pos = 0;
  const len = paramsText.length;
  while (pos < len) {
    const param = nextParamKey(paramsText, pos);
    if (param === null) break;
    const { key } = param;
    pos = param.valueStart;

    let val = '';
    if (pos < len && paramsText[pos] === '"') {
      // RFC 7578 §4.2 / WHATWG FormData: backslashes in Content-Disposition quoted values
      // are literal path characters (e.g. Windows paths like `dir\file.csv`), not escape prefixes.
      pos += 1;
      const closeQuote = paramsText.indexOf('"', pos);
      if (closeQuote >= 0) {
        val = paramsText.slice(pos, closeQuote);
        pos = closeQuote + 1;
      } else {
        val = paramsText.slice(pos);
        pos = len;
      }
    } else {
      const nextSemi = paramsText.indexOf(';', pos);
      const end = nextSemi >= 0 ? nextSemi : len;
      val = paramsText.slice(pos, end).trim();
      pos = end;
    }

    if (key === 'name') info.name = val;
    else if (key === 'filename') info.filename = val;
    else if (key === 'filename*') filenameStar = decodeRfc5987Value(val) ?? filenameStar;
  }

  if (filenameStar !== undefined) info.filename = filenameStar;
  return info;
}

function parsePartHeaders(
  headerBuf: Buffer,
  maxHeaderPairs: number
): { name?: string; filename?: string; mimeType: string; transferEncoding: string } {
  const lines = headerBuf.toString('utf-8').split('\r\n');
  const headers = new Map<string, string>();
  let pairCount = 0;

  for (const line of lines) {
    if (line.length === 0) continue;
    const colon = line.indexOf(':');
    if (colon <= 0) throw new TypeError('Malformed multipart part header.');
    pairCount += 1;
    if (pairCount > maxHeaderPairs) {
      throw new TypeError('Multipart part exceeds maximum header count.');
    }
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    headers.set(key, val);
  }

  const disposition = headers.get('content-disposition');
  if (!disposition) throw new TypeError('Multipart part missing Content-Disposition header.');
  const { name, filename } = parseDispositionParams(disposition);

  const rawType = headers.get('content-type') ?? 'text/plain';
  const semiIdx = rawType.indexOf(';');
  const mimeType = (semiIdx >= 0 ? rawType.slice(0, semiIdx) : rawType).trim().toLowerCase() || 'application/octet-stream';
  const transferEncoding = (headers.get('content-transfer-encoding') ?? '7bit').trim().toLowerCase();
  return { name, filename, mimeType, transferEncoding };
}

type ParserState = 'preamble' | 'after-boundary' | 'headers' | 'body' | 'epilogue';

interface ActiveFieldPart {
  kind: 'field';
  name: string | undefined;
  nameTruncated: boolean;
  chunks: Buffer[];
  bytes: number;
  valueTruncated: boolean;
}

interface ActiveFilePart {
  kind: 'file';
  stream: MultipartFileStream;
}

type ActivePart = ActiveFieldPart | ActiveFilePart;

export class MultipartStreamParser extends Writable {
  private readonly firstDelim: Buffer;
  private readonly nextDelim: Buffer;
  private readonly maxFieldNameBytes: number;
  private readonly maxFieldBytes: number;
  private readonly maxFields: number;
  private readonly maxFiles: number;
  private readonly maxParts: number;
  private readonly maxHeaderPairs: number;

  private state: ParserState = 'preamble';
  private buf: Buffer = Buffer.alloc(0);
  private preambleBytes = 0;
  private partCount = 0;
  private fileCount = 0;
  private fieldCount = 0;
  private activePart: ActivePart | null = null;
  private limitHit = false;

  constructor(options: MultipartParserOptions) {
    super();
    const boundary = extractBoundary(options.contentType);
    this.firstDelim = Buffer.from(`--${boundary}`, 'latin1');
    this.nextDelim = Buffer.from(`\r\n--${boundary}`, 'latin1');
    this.maxFieldNameBytes = options.limits?.fieldNameSize ?? DEFAULT_MAX_FIELD_NAME_BYTES;
    this.maxFieldBytes = options.limits?.fieldSize ?? DEFAULT_MAX_FIELD_BYTES;
    this.maxFields = options.limits?.fields ?? DEFAULT_MAX_FIELDS;
    this.maxFiles = options.limits?.files ?? DEFAULT_MAX_FILES;
    this.maxParts = options.limits?.parts ?? DEFAULT_MAX_PARTS;
    this.maxHeaderPairs = options.limits?.headerPairs ?? DEFAULT_MAX_HEADER_PAIRS;
  }

  private writeToFileStream(stream: MultipartFileStream, slice: Buffer): Promise<void> | void {
    if (slice.length === 0 || stream.destroyed || stream.writableEnded) return;
    if (stream.write(slice)) return;
    return new Promise<void>((resolve) => {
      const done = () => {
        stream.off('drain', done);
        stream.off('close', done);
        stream.off('error', done);
        resolve();
      };
      stream.once('drain', done);
      stream.once('close', done);
      stream.once('error', done);
    });
  }

  private appendFieldSlice(part: ActiveFieldPart, slice: Buffer): void {
    if (slice.length === 0 || part.valueTruncated) return;
    const remaining = this.maxFieldBytes - part.bytes;
    if (slice.length > remaining) {
      if (remaining > 0) {
        part.chunks.push(Buffer.from(slice.subarray(0, remaining)));
        part.bytes += remaining;
      }
      part.valueTruncated = true;
      return;
    }
    part.chunks.push(Buffer.from(slice));
    part.bytes += slice.length;
  }

  private finishActivePart(): void {
    const part = this.activePart;
    if (!part) return;
    this.activePart = null;
    if (part.kind === 'file') {
      if (!part.stream.destroyed && !part.stream.writableEnded) {
        part.stream.end();
      }
      return;
    }
    const text = Buffer.concat(part.chunks, part.bytes).toString('utf-8');
    this.emit('field', part.name, text, part.nameTruncated, part.valueTruncated);
  }

  private beginPartFromHeaders(headerBuf: Buffer): void {
    const { name, filename, mimeType, transferEncoding } = parsePartHeaders(headerBuf, this.maxHeaderPairs);
    this.partCount += 1;
    if (this.partCount > this.maxParts) {
      this.limitHit = true;
      this.emit('partsLimit');
      return;
    }
    const isFile = filename !== undefined;
    if (isFile) {
      this.fileCount += 1;
      if (this.fileCount > this.maxFiles) {
        this.limitHit = true;
        this.emit('filesLimit');
        return;
      }
      const stream = Object.assign(new PassThrough(), { truncated: false }) as MultipartFileStream;
      this.activePart = { kind: 'file', stream };
      this.emit('file', name, stream, filename, transferEncoding, mimeType);
      return;
    }

    this.fieldCount += 1;
    if (this.fieldCount > this.maxFields) {
      this.limitHit = true;
      this.emit('fieldsLimit');
      return;
    }
    const nameTruncated = name !== undefined && Buffer.byteLength(name, 'utf-8') > this.maxFieldNameBytes;
    this.activePart = {
      kind: 'field',
      name,
      nameTruncated,
      chunks: [],
      bytes: 0,
      valueTruncated: false,
    };
  }

  private stepPreamble(eof: boolean): boolean {
    if (this.buf.length < this.firstDelim.length) return false;
    if (this.buf.subarray(0, this.firstDelim.length).equals(this.firstDelim)) {
      const verdict = inspectBoundarySuffix(this.buf, this.firstDelim.length, eof);
      if (verdict === 'need-more') return false;
      if (verdict === 'match') {
        this.buf = this.buf.subarray(this.firstDelim.length);
        this.state = 'after-boundary';
        return true;
      }
    }
    let searchFrom = 0;
    while (searchFrom < this.buf.length) {
      const idx = this.buf.indexOf(this.nextDelim, searchFrom);
      if (idx < 0) break;
      const verdict = inspectBoundarySuffix(this.buf, idx + this.nextDelim.length, eof);
      if (verdict === 'need-more') {
        if (idx > 0) {
          this.preambleBytes += idx;
          if (this.preambleBytes > MAX_PREAMBLE_BYTES) {
            throw new TypeError('Multipart: Initial boundary not found within preamble limit.');
          }
          this.buf = Buffer.from(this.buf.subarray(idx));
        }
        return false;
      }
      if (verdict === 'match') {
        this.buf = this.buf.subarray(idx + this.nextDelim.length);
        this.state = 'after-boundary';
        return true;
      }
      searchFrom = idx + 1;
    }
    const keep = this.nextDelim.length - 1;
    if (this.buf.length > keep) {
      this.preambleBytes += this.buf.length - keep;
      if (this.preambleBytes > MAX_PREAMBLE_BYTES) {
        throw new TypeError('Multipart: Initial boundary not found within preamble limit.');
      }
      this.buf = Buffer.from(this.buf.subarray(this.buf.length - keep));
    }
    return false;
  }

  private stepAfterBoundary(): boolean {
    if (this.buf.length < 2) return false;
    if (this.buf[0] === 0x2d && this.buf[1] === 0x2d) {
      this.buf = Buffer.alloc(0);
      this.state = 'epilogue';
      return false;
    }
    let pos = 0;
    while (pos < this.buf.length && (this.buf[pos] === 0x20 || this.buf[pos] === 0x09)) {
      pos += 1;
      if (pos > MAX_BOUNDARY_LWSP_BYTES) {
        throw new TypeError('Multipart: Malformed delimiter after boundary.');
      }
    }
    if (pos + 2 > this.buf.length) return false;
    if (this.buf[pos] === CRLF[0] && this.buf[pos + 1] === CRLF[1]) {
      this.buf = this.buf.subarray(pos + 2);
      this.state = 'headers';
      return true;
    }
    throw new TypeError('Multipart: Malformed delimiter after boundary.');
  }

  private stepHeaders(): boolean {
    if (this.buf.length >= 2 && this.buf[0] === CRLF[0] && this.buf[1] === CRLF[1]) {
      throw new TypeError('Multipart part missing Content-Disposition header.');
    }
    const endIdx = this.buf.indexOf(HEADER_END);
    if (endIdx < 0) {
      if (this.buf.length > MAX_HEADER_BLOCK_BYTES) {
        throw new TypeError('Multipart part header block exceeds maximum size.');
      }
      return false;
    }
    if (endIdx > MAX_HEADER_BLOCK_BYTES) {
      throw new TypeError('Multipart part header block exceeds maximum size.');
    }
    const headerBuf = this.buf.subarray(0, endIdx);
    this.buf = this.buf.subarray(endIdx + HEADER_END.length);
    this.beginPartFromHeaders(headerBuf);
    this.state = 'body';
    return !this.limitHit;
  }

  private async emitBodySlice(slice: Buffer): Promise<void> {
    if (slice.length === 0) return;
    if (this.activePart?.kind === 'file') {
      const wait = this.writeToFileStream(this.activePart.stream, slice);
      if (wait) await wait;
    } else if (this.activePart?.kind === 'field') {
      this.appendFieldSlice(this.activePart, slice);
    }
  }

  private async stepBody(eof: boolean): Promise<boolean> {
    let searchFrom = 0;
    while (searchFrom < this.buf.length) {
      const idx = this.buf.indexOf(this.nextDelim, searchFrom);
      if (idx < 0) break;
      const verdict = inspectBoundarySuffix(this.buf, idx + this.nextDelim.length, eof);
      if (verdict === 'need-more') {
        if (idx > 0) {
          const prefix = this.buf.subarray(0, idx);
          this.buf = Buffer.from(this.buf.subarray(idx));
          await this.emitBodySlice(prefix);
        }
        return false;
      }
      if (verdict === 'match') {
        const tail = this.buf.subarray(0, idx);
        this.buf = this.buf.subarray(idx + this.nextDelim.length);
        await this.emitBodySlice(tail);
        this.finishActivePart();
        this.state = 'after-boundary';
        return true;
      }
      searchFrom = idx + 1;
    }

    const safeLen = this.buf.length - (this.nextDelim.length - 1);
    if (safeLen > 0) {
      const safeSlice = this.buf.subarray(0, safeLen);
      this.buf = Buffer.from(this.buf.subarray(safeLen));
      await this.emitBodySlice(safeSlice);
    }
    return false;
  }

  private async drain(eof: boolean): Promise<void> {
    while (!this.destroyed && !this.limitHit) {
      if (this.state === 'epilogue') {
        this.buf = Buffer.alloc(0);
        return;
      }
      if (this.state === 'preamble') {
        if (!this.stepPreamble(eof)) return;
      } else if (this.state === 'after-boundary') {
        if (!this.stepAfterBoundary()) return;
      } else if (this.state === 'headers') {
        if (!this.stepHeaders()) return;
      } else if (this.state === 'body') {
        if (!(await this.stepBody(eof))) return;
      }
    }
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    if (this.limitHit || this.state === 'epilogue') {
      callback();
      return;
    }
    const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this.buf = this.buf.length === 0 ? piece : Buffer.concat([this.buf, piece]);
    this.drain(false).then(
      () => callback(),
      (err: unknown) => callback(err instanceof Error ? err : new Error(String(err)))
    );
  }

  override _final(callback: (error?: Error | null) => void): void {
    if (this.limitHit || this.state === 'epilogue') {
      callback();
      return;
    }
    this.drain(true).then(
      () => {
        if (this.limitHit || this.state === 'epilogue') {
          callback();
          return;
        }
        if (this.state === 'after-boundary' && this.buf.length >= 2 && this.buf[0] === 0x2d && this.buf[1] === 0x2d) {
          this.state = 'epilogue';
          callback();
          return;
        }
        if (this.activePart?.kind === 'file') {
          this.activePart.stream.truncated = true;
          this.activePart.stream.end();
          this.activePart = null;
        }
        callback(new TypeError('Unexpected end of multipart data.'));
      },
      (err: unknown) => callback(err instanceof Error ? err : new Error(String(err)))
    );
  }

  override _destroy(err: Error | null, callback: (error?: Error | null) => void): void {
    if (this.activePart?.kind === 'file') {
      this.activePart.stream.destroy();
    }
    this.activePart = null;
    this.buf = Buffer.alloc(0);
    callback(err);
  }
}
