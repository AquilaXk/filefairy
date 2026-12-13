import zlib from 'node:zlib';
import { CorruptStreamError, DecompressionLimitError, UnprocessableCadInputError } from '../../types';
import { decompressBzip2 } from '../bzip2';
import {
  MAX_SKETCH_BYTES,
  MAX_SKETCH_INFLATE_RATIO,
  MAX_SKETCH_LINE_BYTES,
  MIN_SKETCH_INFLATE_BYTES,
} from './sketch-limits';

const GZIP_MAGIC = [0x1f, 0x8b];
const BZIP2_MAGIC = [0x42, 0x5a, 0x68];
const LF = 0x0a;
const CR = 0x0d;
const NEWLINE_OR_END = -1;

function startsWith(buf: Buffer, prefix: readonly number[]): boolean {
  return prefix.every((byte, index) => buf[index] === byte);
}

function inflateLimit(compressedBytes: number): number {
  return Math.min(MAX_SKETCH_BYTES, Math.max(MIN_SKETCH_INFLATE_BYTES, compressedBytes * MAX_SKETCH_INFLATE_RATIO));
}

/**
 * The text of a drawing: the bytes themselves, or the bytes inside a gzip or bzip2 wrapper (the original programs had loaders
 * for both, picked by the first bytes, not by the name). The output is capped by a size and by a ratio to the compressed bytes.
 */
export function unwrapSketchBytes(input: Buffer): Buffer {
  let output = input;
  if (startsWith(input, GZIP_MAGIC)) output = gunzipBounded(input);
  else if (startsWith(input, BZIP2_MAGIC)) output = bunzipBounded(input);
  if (output.length > MAX_SKETCH_BYTES) throw new DecompressionLimitError(`The drawing is larger than the ${MAX_SKETCH_BYTES}-byte limit.`);
  return output;
}

function gunzipBounded(input: Buffer): Buffer {
  const limit = inflateLimit(input.length);
  try {
    return zlib.gunzipSync(input, { maxOutputLength: limit });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') {
      throw new DecompressionLimitError(`The gzip wrapper of the drawing expands past ${limit} bytes (a ratio over ${MAX_SKETCH_INFLATE_RATIO} to 1 or the size limit).`);
    }
    throw new UnprocessableCadInputError(`The gzip wrapper of the drawing is damaged: ${(error as Error).message}.`);
  }
}

function bunzipBounded(input: Buffer): Buffer {
  try {
    return decompressBzip2(input, inflateLimit(input.length));
  } catch (error) {
    if (error instanceof CorruptStreamError) throw new UnprocessableCadInputError(`The bzip2 wrapper of the drawing is damaged: ${error.message}`);
    throw error;
  }
}

/** The lines of a drawing, read one at a time as byte ranges: a picture or a text block is read raw, the other lines as records. */
export class SketchLines {
  private pos = 0;

  constructor(private readonly bytes: Buffer) {}

  get done(): boolean {
    return this.pos >= this.bytes.length;
  }

  /** The next line without its line end (LF or CR LF), or null at the end of the file. */
  nextBytes(): Buffer | null {
    if (this.done) return null;
    const lf = this.bytes.indexOf(LF, this.pos);
    const end = lf === NEWLINE_OR_END ? this.bytes.length : lf;
    if (end - this.pos > MAX_SKETCH_LINE_BYTES) {
      throw new DecompressionLimitError(`A line of the drawing is longer than ${MAX_SKETCH_LINE_BYTES} bytes.`);
    }
    const stop = end > this.pos && this.bytes[end - 1] === CR ? end - 1 : end;
    const line = this.bytes.subarray(this.pos, stop);
    this.pos = lf === NEWLINE_OR_END ? this.bytes.length : lf + 1;
    return line;
  }

  /** The next line as a string with one character for each byte. */
  next(): string | null {
    const line = this.nextBytes();
    return line === null ? null : line.toString('latin1');
  }
}

const SKETCH_MAGIC = /^##(Sketch|sK1) +1(?: +(\d+))?[ \t]*$/;
const MAGIC_PREFIX = /^##(?:Sketch|sK1)\b/;

export interface SketchMagic {
  format: 'sk' | 'sk1';
  minor: number;
}

/** Reads the first line. Anything but the magic of a Sketch or sK1 drawing, and a file that is the magic and nothing more, is refused. */
export function readSketchMagic(lines: SketchLines): SketchMagic {
  const first = lines.next();
  if (first === null || !MAGIC_PREFIX.test(first)) {
    throw new UnprocessableCadInputError('The file is not a Sketch (.sk) or sK1 (.sk1) drawing: its first line is not the "##Sketch 1" or "##sK1 1" header.');
  }
  const match = SKETCH_MAGIC.exec(first);
  if (!match) {
    throw new UnprocessableCadInputError(
      /^##(?:Sketch|sK1)\s*$/.test(first)
        ? 'The file holds only the Sketch or sK1 header and no drawing: it is truncated.'
        : 'The header of the Sketch or sK1 drawing names a format version this reader does not know (it reads version 1).'
    );
  }
  return { format: match[1] === 'sK1' ? 'sk1' : 'sk', minor: match[2] === undefined ? 0 : Number(match[2]) };
}
