import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  READER_MAX_DECOMPRESSED_BYTES,
  READER_MAX_INPUT_BYTES,
  READER_MAX_OBJECTS,
  assertReadableDgn,
  convertDgnToDxf,
  dgnReaderArguments,
  identifyDgnVersion,
} from '../src/lib/conversions/cad-dgn';
import { convertFile } from '../src/lib/conversions';
import { convertVectorCad } from '../src/lib/conversions/vector-cad';
import { isFormatCompatibleWithMagicBytes } from '../src/lib/registry';
import {
  CadGeometryError,
  CpuTaskTimeoutError,
  EngineMissingError,
  EngineUnavailableError,
  UnprocessableCadInputError,
} from '../src/lib/types';
import { buildCompoundFile } from './helpers/cfb-craft';
import { requireDgnSample } from './helpers/dgn-samples';
import { getOracleToolPath } from './helpers/differential-oracle';
import { skipUnless } from './helpers/strict-skip';
import { runWithoutFileConfinement } from './helpers/unconfined-files';

// The stand-in programs of this suite write their records outside the job directory, which the file confinement refuses (policy 248).
runWithoutFileConfinement();

const DGN_V7 = Buffer.concat([Buffer.from([0x08, 0x09, 0xfe, 0x02]), Buffer.alloc(128)]);
const DGN_V8 = buildCompoundFile([{ name: 'Dgn~H', data: Buffer.alloc(32) }]);
const DOC_V8 = buildCompoundFile([{ name: 'WordDocument', data: Buffer.alloc(32) }]);
const cadkit = getOracleToolPath('cadkit');
const haveReader = !skipUnless('cadkit', cadkit !== null);

const scratch: string[] = [];
function tmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of scratch) fs.rmSync(dir, { recursive: true, force: true });
});

async function withReader<T>(program: string | undefined, body: () => Promise<T>): Promise<T> {
  const before = process.env.CADKIT_PATH;
  if (program === undefined) delete process.env.CADKIT_PATH;
  else process.env.CADKIT_PATH = program;
  try {
    return await body();
  } finally {
    if (before === undefined) delete process.env.CADKIT_PATH;
    else process.env.CADKIT_PATH = before;
  }
}

function standIn(name: string, body: string): string {
  const file = path.join(tmpDir('dgn-standin-'), name);
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return file;
}

const OUTPUT_ARG = 'for out; do :; done';
const MINIMAL_DXF = '  0\nSECTION\n  2\nENTITIES\n  0\nLINE\n  8\n0\n 10\n0.0\n 20\n0.0\n 30\n0.0\n 11\n1.0\n 21\n1.0\n 31\n0.0\n  0\nENDSEC\n  0\nEOF\n';

async function failureOf(run: () => Promise<unknown>): Promise<Error> {
  try {
    await run();
  } catch (error) {
    return error as Error;
  }
  throw new Error('expected the conversion to fail');
}

beforeAll(() => {
  if (haveReader) process.env.CADKIT_PATH ??= cadkit as string;
});

describe('identifyDgnVersion and assertReadableDgn', () => {
  it('reads the V7 design file header and a V8 compound file holding Dgn~H', () => {
    expect(identifyDgnVersion(DGN_V7)).toBe('V7');
    expect(identifyDgnVersion(DGN_V8)).toBe('V8');
  });

  it.each([
    ['empty bytes', Buffer.alloc(0)],
    ['a DXF', Buffer.from('  0\nSECTION\n  2\nHEADER\n')],
    ['a PDF', Buffer.from('%PDF-1.7\n')],
    ['a compound file of another kind', DOC_V8],
    ['a V8 compound file without the Dgn~H stream', buildCompoundFile([{ name: 'Dgn-Md/#000000/Dgn^G/$1', data: Buffer.alloc(64) }])],
    ['the V7 header after another byte', Buffer.concat([Buffer.from([0]), Buffer.from([0x08, 0x09, 0xfe, 0x02])])],
  ])('does not take %s for a DGN', (_name, bytes) => {
    expect(identifyDgnVersion(bytes)).toBeNull();
    expect(() => assertReadableDgn(bytes)).toThrow(CadGeometryError);
  });

  it('accepts both generations and names the version', () => {
    expect(assertReadableDgn(DGN_V7)).toBe('V7');
    expect(assertReadableDgn(DGN_V8)).toBe('V8');
  });

  it('gates signatures on the header and the DGN stream, never on the extension alone', () => {
    expect(isFormatCompatibleWithMagicBytes(DGN_V7, 'dgn')).toBe(true);
    expect(isFormatCompatibleWithMagicBytes(DGN_V8, 'dgn')).toBe(true);
    expect(isFormatCompatibleWithMagicBytes(DOC_V8, 'dgn')).toBe(false);
    expect(isFormatCompatibleWithMagicBytes(Buffer.from('plain text\n'), 'dgn')).toBe(false);
    expect(isFormatCompatibleWithMagicBytes(DGN_V7, 'dwg')).toBe(false);
  });
});

describe('the reader arguments', () => {
  it('passes the input, decompressed and object bounds before the convert command', () => {
    expect(dgnReaderArguments('/tmp/input.dgn', '/tmp/output.dxf')).toEqual([
      '--max-input-bytes',
      String(READER_MAX_INPUT_BYTES),
      '--max-decompressed-bytes',
      String(READER_MAX_DECOMPRESSED_BYTES),
      '--max-objects',
      String(READER_MAX_OBJECTS),
      'convert',
      '/tmp/input.dgn',
      '/tmp/output.dxf',
    ]);
  });
});

describe('a missing or failing reader never passes for a conversion', () => {
  it('answers a typed engine-unavailable error (503) when the program is not installed', async () => {
    await withReader('/nonexistent/cadkit', async () => {
      const failure = await convertDgnToDxf(DGN_V7, {}).then(
        () => null,
        (error: unknown) => error
      );
      expect(failure).toBeInstanceOf(EngineUnavailableError);
      expect(failure).toBeInstanceOf(EngineMissingError);
      expect((failure as EngineUnavailableError).engineName).toBe('cadkit');
    });
  });

  it('answers 422 when the program exits with an error, without the path of its scratch directory in the message', async () => {
    const reader = standIn('cadkit', 'echo "error: invalid data at offset 4: bad header" >&2; exit 1');
    await withReader(reader, async () => {
      const failure = await failureOf(() => convertDgnToDxf(DGN_V7, {}));
      expect(failure).toBeInstanceOf(UnprocessableCadInputError);
      expect(failure).not.toBeInstanceOf(EngineMissingError);
      expect(failure.message).not.toContain(os.tmpdir());
    });
  });

  it('answers 422 with the reader limit message when the program reports its limit exceeded', async () => {
    const reader = standIn('cadkit', 'echo "error: limit exceeded: more than 1000000 objects" >&2; exit 1');
    await withReader(reader, async () => {
      const failure = await failureOf(() => convertDgnToDxf(DGN_V7, {}));
      expect(failure).toBeInstanceOf(UnprocessableCadInputError);
      expect(failure.message).toMatch(/exceeds the reader limits/i);
    });
  });

  it('answers 422 when the program exits 0 without writing a file', async () => {
    const reader = standIn('cadkit', 'exit 0');
    await withReader(reader, async () => {
      const failure = await failureOf(() => convertDgnToDxf(DGN_V7, {}));
      expect(failure).toBeInstanceOf(UnprocessableCadInputError);
      expect(failure.message).toBe('The DGN reader wrote no drawing from this file.');
    });
  });

  it.each([
    ['text that is no DXF', 'this is not a drawing\n'],
    ['a DXF cut off before its EOF record', MINIMAL_DXF.slice(0, MINIMAL_DXF.length - 8)],
  ])('answers 422 for %s and does not hand it to the DXF path', async (_name, content) => {
    const reader = standIn('cadkit', `${OUTPUT_ARG}\nprintf '%s' '${content.replaceAll("'", '')}' > "$out"`);
    await withReader(reader, async () => {
      const failure = await failureOf(() => convertDgnToDxf(DGN_V7, {}));
      expect(failure).toBeInstanceOf(UnprocessableCadInputError);
      expect((failure as UnprocessableCadInputError).status).toBe(422);
      expect(failure.message).toMatch(/^The DGN reader wrote no usable drawing: /);
    });
  });

  it('hands over the DXF a program wrote when it is well formed, and passes the bounds', async () => {
    const argsFile = path.join(tmpDir('dgn-args-'), 'args.txt');
    const reader = standIn('cadkit', `printf '%s\\n' "$@" > '${argsFile}'\n${OUTPUT_ARG}\nprintf '%s' '${MINIMAL_DXF}' > "$out"`);
    await withReader(reader, async () => {
      const dxf = await convertDgnToDxf(DGN_V7, {});
      expect(dxf.toString('utf8')).toBe(MINIMAL_DXF);
    });
    const args = fs.readFileSync(argsFile, 'utf8').trim().split('\n');
    expect(args.slice(0, 7)).toEqual([
      '--max-input-bytes',
      String(READER_MAX_INPUT_BYTES),
      '--max-decompressed-bytes',
      String(READER_MAX_DECOMPRESSED_BYTES),
      '--max-objects',
      String(READER_MAX_OBJECTS),
      'convert',
    ]);
    expect(path.basename(args[7])).toBe('input.dgn');
    expect(path.basename(args[8])).toBe('output.dxf');
  });

  it('answers 422 when the program is killed by a signal (a crash on a damaged file)', async () => {
    const reader = standIn('cadkit', 'kill -SEGV $$');
    await withReader(reader, async () => {
      const failure = await failureOf(() => convertDgnToDxf(DGN_V7, {}));
      expect(failure).toBeInstanceOf(UnprocessableCadInputError);
      expect(failure.message).toBe('The DGN reader ran out of memory or crashed on this drawing.');
    });
  });

  it('stops a program that does not finish within the time of the conversion, with a typed timeout', async () => {
    const reader = standIn('cadkit', 'sleep 30');
    await withReader(reader, async () => {
      const failure = await convertDgnToDxf(DGN_V7, { timeoutMs: 700 }).then(
        () => null,
        (error: unknown) => error
      );
      expect(failure).toBeInstanceOf(CpuTaskTimeoutError);
      expect((failure as CpuTaskTimeoutError).status).toBe(422);
    });
  });

  it('stops a program when the job is cancelled', async () => {
    const reader = standIn('cadkit', 'sleep 30');
    await withReader(reader, async () => {
      const controller = new AbortController();
      const pending = convertDgnToDxf(DGN_V7, { signal: controller.signal }).then(
        () => null,
        (error: unknown) => error
      );
      setTimeout(() => controller.abort(new Error('cancelled')), 300);
      const failure = await pending;
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toMatch(/cancel/);
    });
  });

  it('refuses bytes that are no DGN with a 400 before starting the reader', async () => {
    const marker = path.join(tmpDir('dgn-marker-'), 'started');
    const reader = standIn('cadkit', `touch '${marker}'`);
    await withReader(reader, async () => {
      const failure = await failureOf(() => convertDgnToDxf(Buffer.from('not a dgn'), {}));
      expect(failure).toBeInstanceOf(CadGeometryError);
      expect((failure as CadGeometryError).status).toBe(400);
    });
    expect(fs.existsSync(marker)).toBe(false);
  });

  describe('leaves no scratch directory behind once the call has settled', () => {
    async function leftIn(privateTmp: string, run: () => Promise<unknown>): Promise<string[]> {
      const previous = process.env.TMPDIR;
      process.env.TMPDIR = privateTmp;
      try {
        await run().catch(() => undefined);
      } finally {
        if (previous === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = previous;
      }
      return fs.readdirSync(privateTmp);
    }

    it('after the reader fails', async () => {
      const reader = standIn('cadkit', 'exit 1');
      const privateTmp = tmpDir('dgn-private-tmp-');
      await withReader(reader, async () => {
        expect(await leftIn(privateTmp, () => convertDgnToDxf(DGN_V7, {}))).toEqual([]);
      });
    });

    it('after the reader overruns its time', async () => {
      const reader = standIn('cadkit', 'sleep 30');
      await withReader(reader, async () => {
        expect(await leftIn(tmpDir('dgn-private-tmp-'), () => convertDgnToDxf(DGN_V7, { timeoutMs: 700 }))).toEqual([]);
      });
    });
  });
});

describe.skipIf(!haveReader)('the pinned reader on real GDAL DGN fixtures', () => {
  it('converts the V7 fixture to DXF, SVG, PDF and PNG', async (ctx) => {
    const dgn = await requireDgnSample(ctx, 'dgn-gdal-smalltest.dgn');
    const dxf = await convertVectorCad(dgn, 'dgn', 'dxf', {}, 'smalltest.dgn');
    expect(dxf.mimeType).toBe('image/vnd.dxf');
    const text = dxf.buffer.toString('latin1');
    expect(text).toContain('ENTITIES');
    expect(text).toContain('Demo Text');
    expect(text.trimEnd().split(/\r?\n/).slice(-2).map((line) => line.trim())).toEqual(['0', 'EOF']);
    const svg = await convertFile(dgn, 'dgn', 'svg', {}, 'smalltest.dgn');
    expect(svg.mimeType).toBe('image/svg+xml');
    expect(svg.buffer.toString('utf-8')).toContain('<svg');
    const pdf = await convertFile(dgn, 'dgn', 'pdf', {}, 'smalltest.dgn');
    expect(pdf.buffer.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    const png = await convertFile(dgn, 'dgn', 'png', {}, 'smalltest.dgn');
    expect(png.buffer.subarray(0, 8).toString('latin1')).toBe('\x89PNG\r\n\x1a\n');
  }, 60_000);

  it('converts the V8 compound-file fixture to DXF and SVG', async (ctx) => {
    const dgn = await requireDgnSample(ctx, 'dgn-gdal-test_dgnv8.dgn');
    const dxf = await convertVectorCad(dgn, 'dgn', 'dxf', {}, 'test.dgn');
    const text = dxf.buffer.toString('latin1');
    expect(text).toContain('ENTITIES');
    expect(text).toContain('myT');
    expect(text.trimEnd().split(/\r?\n/).slice(-2).map((line) => line.trim())).toEqual(['0', 'EOF']);
    const svg = await convertFile(dgn, 'dgn', 'svg', {}, 'test.dgn');
    expect(svg.buffer.toString('utf-8')).toMatch(/<svg[^>]+xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  }, 60_000);

  const LIMIT_TEST_TIMEOUT_MS = 60_000;

  /** Deflates `bytes` zero bytes without holding the uncompressed buffer in memory. */
  async function deflatedZeros(bytes: number): Promise<Buffer> {
    const deflate = zlib.createDeflate({ level: 9 });
    const chunks: Buffer[] = [];
    deflate.on('data', (chunk: Buffer) => chunks.push(chunk));
    const done = new Promise<Buffer>((resolve, reject) => {
      deflate.on('end', () => resolve(Buffer.concat(chunks)));
      deflate.on('error', reject);
    });
    const block = Buffer.alloc(1024 * 1024);
    for (let left = bytes; left > 0; left -= block.length) {
      const piece = left >= block.length ? block : block.subarray(0, left);
      if (!deflate.write(piece)) await once(deflate, 'drain');
    }
    deflate.end();
    return done;
  }

  it('stops a V8 page whose compressed data expands past the decompression limit', async () => {
    const bomb = await deflatedZeros(READER_MAX_DECOMPRESSED_BYTES + 4 * 1024 * 1024);
    const file = buildCompoundFile([
      { name: 'Dgn~H', data: Buffer.alloc(32) },
      { name: 'Dgn^Ix/Dgn~Mix', data: bomb },
    ]);
    const failure = await failureOf(() => convertDgnToDxf(file, { timeoutMs: LIMIT_TEST_TIMEOUT_MS }));
    expect(failure).toBeInstanceOf(UnprocessableCadInputError);
    expect(failure.message).toMatch(/exceeds the reader limits/i);
  }, LIMIT_TEST_TIMEOUT_MS);

  it('stops a V8 page that decodes more objects than the object limit', async () => {
    // Each record is a 4-byte prefix followed by a 12-byte element whose length word (at +8) is 6 words (12 bytes).
    const record = Buffer.alloc(16);
    record.writeUInt32LE(6, 8);
    const count = READER_MAX_OBJECTS + 1;
    const data = Buffer.alloc(record.length * count);
    for (let at = 0; at < data.length; at += record.length) record.copy(data, at);
    const pageHeader = Buffer.alloc(16);
    pageHeader.writeUInt32LE(2, 4);
    const page = Buffer.concat([pageHeader, zlib.deflateSync(data, { level: 9 })]);
    const file = buildCompoundFile([
      { name: 'Dgn~H', data: Buffer.alloc(32) },
      { name: 'Dgn-Md/#000000/Dgn^G/$1', data: page },
    ]);
    const failure = await failureOf(() => convertDgnToDxf(file, { timeoutMs: LIMIT_TEST_TIMEOUT_MS }));
    expect(failure).toBeInstanceOf(UnprocessableCadInputError);
    expect(failure.message).toMatch(/exceeds the reader limits/i);
  }, LIMIT_TEST_TIMEOUT_MS);
});
