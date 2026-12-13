import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  isPureDataConvertible,
  convertPureData,
} from '@/lib/edge/pure/pure-data';
import { encodeStl, encodeObj } from '@/lib/edge/pure/pure-cad';
import {
  isPureAudioConvertible,
  convertPureAudio,
  encodePcmToWav,
  parseWavPcm,
} from '@/lib/edge/pure/pure-audio';
import {
  isCanvasSupported,
  isPureCanvasConvertible,
  encodeBmpFromImageData,
} from '@/lib/edge/pure/pure-canvas';
import {
  resolveConversionTier,
  checkWasmSimdSupport,
  checkOpfsSupport,
  probeEdgeCapabilities,
} from '@/lib/edge/tier-router';
import {
  tryProcessClientEdge,
  executeItemConversion,
} from '@/lib/client-converter';
import { ConversionQueueItem } from '@/lib/types';
import { PLAN_MAX_FILE_BYTES } from '@/lib/plan-limits';
import { getViewerMaxFileBytes, setViewerPlan } from '@/lib/viewer-plan';
import * as path from 'node:path';
import { collectModuleGraph, identifierUses, parseSource } from './helpers/ts-source';

describe('Phase 1: Pure Isomorphic Fast-Path & Edge Infrastructure (L0)', () => {
  let originalWindow: any;
  let originalUrl: any;

  beforeEach(() => {
    originalWindow = (globalThis as any).window;
    originalUrl = (globalThis as any).URL;
  });

  afterEach(() => {
    if (originalWindow === undefined) {
      delete (globalThis as any).window;
    } else {
      (globalThis as any).window = originalWindow;
    }
    (globalThis as any).URL = originalUrl;
    vi.restoreAllMocks();
  });
  // ==========================================================================
  // 1. Dependency Isolation & Purity Verification
  // ==========================================================================
  describe('Dependency Isolation Audit', () => {
    // The modules are followed through every run-time import, so a heavy dependency pulled in by a helper of a
    // helper is found; text matching on the entry file alone would miss it. Type-only imports are erased and do
    // not count.
    const SRC_ROOT = path.join(process.cwd(), 'src');
    const pureGraph = (name: string) => collectModuleGraph(path.join(SRC_ROOT, 'lib/edge/pure', `${name}.ts`), SRC_ROOT);
    const relativeFiles = (graph: ReturnType<typeof pureGraph>) => graph.files.map((file) => path.relative(SRC_ROOT, file));

    it('pure-data.ts reaches no package beyond the YAML and CSV parsers, and no server-side conversion module', () => {
      const graph = pureGraph('pure-data');
      expect(graph.externalSpecifiers).toEqual(['yaml']);
      expect(relativeFiles(graph).filter((file) => /office|pdf|sharp|vector-cad/i.test(file))).toEqual([]);
    });

    it('pure-cad.ts reaches no conversion module and no external package: it only encodes meshes, STEP and IGES are read on the server', () => {
      const graph = pureGraph('pure-cad');
      expect(graph.externalSpecifiers).toEqual([]);
      expect(relativeFiles(graph).filter((file) => file.startsWith('lib/conversions/'))).toEqual([]);
    });

    it('the audio path never names the Node Buffer, and converts with the Buffer global removed', () => {
      const graph = pureGraph('pure-audio');
      expect(graph.externalSpecifiers).toEqual([]);
      const audioFiles = graph.files.filter((file) => !/lib\/types\.ts$/.test(file));
      expect(audioFiles.map((file) => path.relative(SRC_ROOT, file))).toContain('lib/edge/pure/pure-audio.ts');
      const bufferUses = audioFiles.flatMap((file) =>
        identifierUses(parseSource(file), 'Buffer').map((position) => `${path.relative(SRC_ROOT, file)}:${position}`)
      );
      expect(bufferUses).toEqual([]);

      const samples = new Int16Array([0, 1000, -1000, 32767, -32768]);
      const wavBytes = encodePcmToWav(samples, 8000, 1);
      vi.stubGlobal('Buffer', undefined);
      try {
        const converted = convertPureAudio(wavBytes, 'wav', 'wav');
        expect(parseWavPcm(converted.data).samples).toEqual(samples);
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  // ==========================================================================
  // 2. Pure Data Engine (CSV, TSV, JSON, YAML)
  // ==========================================================================
  describe('Pure Data Engine (pure-data.ts)', () => {
    it('correctly reports format capability', () => {
      expect(isPureDataConvertible('csv', 'json')).toBe(true);
      expect(isPureDataConvertible('tsv', 'yaml')).toBe(true);
      expect(isPureDataConvertible('json', 'csv')).toBe(true);
      expect(isPureDataConvertible('yaml', 'json')).toBe(true);
      expect(isPureDataConvertible('csv', 'pdf')).toBe(false); // PDF requires server/L2
      expect(isPureDataConvertible('png', 'jpg')).toBe(false);
    });

    it('converts CSV to JSON and TSV with exact field parsing', () => {
      const csv = 'id,name,role\n1,Alice,Engineer\n2,Bob,Designer';
      const jsonRes = convertPureData(csv, 'csv', 'json');
      expect(jsonRes.mimeType).toBe('application/json');
      expect(jsonRes.extension).toBe('json');
      const parsed = JSON.parse(jsonRes.text);
      expect(parsed).toEqual([
        { id: '1', name: 'Alice', role: 'Engineer' },
        { id: '2', name: 'Bob', role: 'Designer' },
      ]);

      // CSV -> TSV
      const tsvRes = convertPureData(csv, 'csv', 'tsv');
      expect(tsvRes.mimeType).toBe('text/tab-separated-values');
      expect(tsvRes.text).toContain('id\tname\trole');
      expect(tsvRes.text).toContain('1\tAlice\tEngineer');
    });

    it('converts JSON to YAML and CSV', () => {
      const jsonStr = JSON.stringify([
        { sku: 'A100', price: 99.5 },
        { sku: 'B200', price: 149.0 },
      ]);
      const yamlRes = convertPureData(jsonStr, 'json', 'yaml');
      expect(yamlRes.mimeType).toBe('application/x-yaml');
      expect(yamlRes.text).toContain('sku: A100');
      expect(yamlRes.text).toContain('price: 99.5');

      const csvRes = convertPureData(jsonStr, 'json', 'csv');
      expect(csvRes.mimeType).toBe('text/csv');
      expect(csvRes.text).toContain('sku,price');
      expect(csvRes.text).toContain('A100,99.5');
    });

    it('converts YAML to JSON and preserves typed array byte representation', () => {
      const yamlStr = 'project: EasyConvert\nversion: 1.0.0\nactive: true';
      const inputBytes = new TextEncoder().encode(yamlStr);
      const res = convertPureData(inputBytes, 'yaml', 'json');
      const parsed = JSON.parse(res.text);
      expect(parsed.project).toBe('EasyConvert');
      expect(parsed.version).toBe('1.0.0');
      expect(parsed.active).toBe(true);
      expect(res.data).toBeInstanceOf(Uint8Array);
      expect(res.data.length).toBeGreaterThan(0);
    });

    it('fails closed on invalid syntax', () => {
      expect(() => convertPureData('{"unclosed: json', 'json', 'yaml')).toThrow(
        /JSON parsing failed/
      );
      expect(() => convertPureData('foo: [unclosed', 'yaml', 'json')).toThrow(
        /YAML parsing failed/
      );
    });

    it('safely serializes JSON primitives and arrays of primitives to CSV/TSV without throwing', () => {
      // A bare value becomes a one-column table headed "value"; records end with CRLF (RFC 4180).
      expect(convertPureData('[10, 20, 30]', 'json', 'csv').text).toBe('value\r\n10\r\n20\r\n30');
      expect(convertPureData('"single string"', 'json', 'tsv').text).toBe('value\r\nsingle string');
      expect(convertPureData('42', 'json', 'csv').text).toBe('value\r\n42');
      // JSON null is no value: the table has its header and no row.
      expect(convertPureData('null', 'json', 'csv').text).toBe('value\r\n');
    });

    it('handles empty or whitespace YAML converting to JSON with valid object rather than string undefined', () => {
      const resEmpty = convertPureData('', 'yaml', 'json');
      expect(resEmpty.text).toBe('{}');
      expect(resEmpty.text).not.toBe('undefined');

      const resWhitespace = convertPureData('   \n  ', 'yaml', 'json');
      expect(resWhitespace.text).toBe('{}');
    });
  });

  // ==========================================================================
  // 3. Pure CAD encoders (mesh to STL/OBJ)
  // ==========================================================================
  describe('Pure CAD Engine (pure-cad.ts)', () => {
    it('sanitizes model names and handles quad/polygon faces in STL and OBJ', () => {
      const quadMesh = {
        name: 'My\nModel\rName',
        vertices: [
          [0, 0, 0],
          [10, 0, 0],
          [10, 10, 0],
          [0, 10, 0],
        ],
        faces: [[0, 1, 2, 3]],
      };

      const stl = encodeStl(quadMesh as unknown as Parameters<typeof encodeStl>[0]);
      expect(stl).toContain('solid My Model Name');
      expect(stl).not.toContain('\nModel');
      // Quad should be triangulated into 2 facets
      const facetCount = (stl.match(/facet normal/g) || []).length;
      expect(facetCount).toBe(2);

      const obj = encodeObj(quadMesh as unknown as Parameters<typeof encodeObj>[0]);
      expect(obj).toContain('o My Model Name');
      expect(obj).toContain('f 1 2 3 4');
    });
  });

  // ==========================================================================
  // 4. Pure Audio Engine (WAV/PCM/MP3)
  // ==========================================================================
  describe('Pure Audio Engine (pure-audio.ts)', () => {
    it('correctly reports audio format capability', () => {
      // MP3 is not a pure target: the server engine encodes it.
      expect(isPureAudioConvertible('wav', 'mp3')).toBe(false);
      expect(isPureAudioConvertible('wav', 'wav')).toBe(true);
      // Raw PCM has no header: it is convertible only when the options describe it.
      expect(isPureAudioConvertible('pcm', 'wav')).toBe(false);
      expect(isPureAudioConvertible('raw', 'mp3')).toBe(false);
      expect(isPureAudioConvertible('pcm', 'wav', { source: { sampleRate: 44100, channels: 2, bitDepth: 16 } })).toBe(true);
      expect(isPureAudioConvertible('wav', 'flac')).toBe(false);
      expect(isPureAudioConvertible('mp3', 'aac')).toBe(false);
    });

    it('encodes PCM samples to standard RIFF WAV and parses them back losslessly', () => {
      const sampleCount = 4410; // 0.1s at 44.1kHz mono
      const originalSamples = new Int16Array(sampleCount);
      for (let i = 0; i < sampleCount; i++) {
        originalSamples[i] = Math.round(Math.sin((i / 44.1) * 2 * Math.PI) * 16000);
      }

      // Encode to WAV
      const wavBytes = encodePcmToWav(originalSamples, 44100, 1);
      expect(wavBytes.length).toBe(44 + sampleCount * 2);

      // Verify RIFF header structure via DataView
      const view = new DataView(wavBytes.buffer, wavBytes.byteOffset, wavBytes.byteLength);
      const riffHeader = String.fromCharCode(
        view.getUint8(0),
        view.getUint8(1),
        view.getUint8(2),
        view.getUint8(3)
      );
      const waveHeader = String.fromCharCode(
        view.getUint8(8),
        view.getUint8(9),
        view.getUint8(10),
        view.getUint8(11)
      );
      expect(riffHeader).toBe('RIFF');
      expect(waveHeader).toBe('WAVE');
      expect(view.getUint32(24, true)).toBe(44100); // Sample rate
      expect(view.getUint16(22, true)).toBe(1); // Channels

      // Parse back to PCM
      const parsed = parseWavPcm(wavBytes);
      expect(parsed.sampleRate).toBe(44100);
      expect(parsed.channels).toBe(1);
      expect(parsed.samples.length).toBe(sampleCount);

      // Exact sample fidelity check
      for (let i = 0; i < 50; i++) {
        expect(parsed.samples[i]).toBe(originalSamples[i]);
      }
    });

    it('executes end-to-end convertPureAudio for WAV to WAV', () => {
      const samples = Int16Array.from({ length: 1152 * 2 }, (_, i) => (i % 200) - 100);
      const wavBytes = encodePcmToWav(samples, 44100, 2);

      const res = convertPureAudio(wavBytes, 'wav', 'wav');
      expect(res.mimeType).toBe('audio/wav');
      expect(res.extension).toBe('wav');
      expect(Buffer.from(res.data).equals(Buffer.from(wavBytes))).toBe(true);
    });

    it('parses WAV with odd-length metadata chunk preceding data chunk', () => {
      // Create a WAV with fmt subchunk, an odd-sized JUNK chunk (15 bytes + 1 pad byte), then data
      const sampleCount = 100;
      const dataBytesLen = sampleCount * 2;
      const junkPayloadLen = 15; // Odd size
      const junkTotalLen = 8 + junkPayloadLen + 1; // 8 hdr + 15 payload + 1 pad = 24 bytes
      const totalSize = 12 + 24 + junkTotalLen + 8 + dataBytesLen;

      const buf = new Uint8Array(totalSize);
      const view = new DataView(buf.buffer);

      // RIFF
      buf.set([0x52, 0x49, 0x46, 0x46], 0);
      view.setUint32(4, totalSize - 8, true);
      buf.set([0x57, 0x41, 0x56, 0x45], 8);

      // fmt
      buf.set([0x66, 0x6d, 0x74, 0x20], 12);
      view.setUint32(16, 16, true);
      view.setUint16(20, 1, true); // PCM
      view.setUint16(22, 1, true); // mono
      view.setUint32(24, 48000, true); // 48kHz
      view.setUint32(28, 96000, true);
      view.setUint16(32, 2, true);
      view.setUint16(34, 16, true); // 16-bit

      // JUNK chunk (odd length 15)
      let off = 36;
      buf.set([0x4a, 0x55, 0x4e, 0x4b], off);
      view.setUint32(off + 4, junkPayloadLen, true);
      off += 8 + junkPayloadLen;
      buf[off++] = 0x00; // Pad byte

      // data chunk
      buf.set([0x64, 0x61, 0x74, 0x61], off);
      view.setUint32(off + 4, dataBytesLen, true);
      off += 8;
      for (let i = 0; i < sampleCount; i++) {
        view.setInt16(off + i * 2, 1234, true);
      }

      const parsed = parseWavPcm(buf);
      expect(parsed.sampleRate).toBe(48000);
      expect(parsed.channels).toBe(1);
      expect(parsed.samples.length).toBe(sampleCount);
      expect(parsed.samples[0]).toBe(1234);
    });

    it('parses 8-bit unsigned and 24-bit signed PCM WAV files', () => {
      // 1. 8-bit unsigned PCM
      const count8 = 64;
      const buf8 = new Uint8Array(44 + count8);
      const v8 = new DataView(buf8.buffer);
      buf8.set([0x52, 0x49, 0x46, 0x46], 0);
      v8.setUint32(4, 36 + count8, true);
      buf8.set([0x57, 0x41, 0x56, 0x45], 8);
      buf8.set([0x66, 0x6d, 0x74, 0x20], 12);
      v8.setUint32(16, 16, true);
      v8.setUint16(20, 1, true); // PCM
      v8.setUint16(22, 1, true); // mono
      v8.setUint32(24, 22050, true);
      v8.setUint32(28, 22050, true);
      v8.setUint16(32, 1, true);
      v8.setUint16(34, 8, true); // 8-bit!
      buf8.set([0x64, 0x61, 0x74, 0x61], 36);
      v8.setUint32(40, count8, true);
      for (let i = 0; i < count8; i++) {
        buf8[44 + i] = 128 + 50; // value +50
      }

      const parsed8 = parseWavPcm(buf8);
      expect(parsed8.sampleRate).toBe(22050);
      expect(parsed8.channels).toBe(1);
      expect(parsed8.samples[0]).toBe(50 << 8);

      // 2. 24-bit signed PCM
      const count24 = 32;
      const data24Len = count24 * 3;
      const buf24 = new Uint8Array(44 + data24Len);
      const v24 = new DataView(buf24.buffer);
      buf24.set([0x52, 0x49, 0x46, 0x46], 0);
      v24.setUint32(4, 36 + data24Len, true);
      buf24.set([0x57, 0x41, 0x56, 0x45], 8);
      buf24.set([0x66, 0x6d, 0x74, 0x20], 12);
      v24.setUint32(16, 16, true);
      v24.setUint16(20, 1, true); // PCM
      v24.setUint16(22, 1, true); // mono
      v24.setUint32(24, 44100, true);
      v24.setUint32(28, 132300, true);
      v24.setUint16(32, 3, true);
      v24.setUint16(34, 24, true); // 24-bit!
      buf24.set([0x64, 0x61, 0x74, 0x61], 36);
      v24.setUint32(40, data24Len, true);
      // Sample 0: 0x123456 -> high 16 bits: 0x1234
      buf24[44] = 0x56;
      buf24[45] = 0x34;
      buf24[46] = 0x12;

      const parsed24 = parseWavPcm(buf24);
      expect(parsed24.samples[0]).toBe(0x1234);
    });

  });

  // ==========================================================================
  // 5. Pure Canvas 2D Transcoder (BMP / OffscreenCanvas)
  // ==========================================================================
  describe('Pure Canvas Engine (pure-canvas.ts)', () => {
    it('correctly reports canvas format capability', () => {
      expect(isPureCanvasConvertible('png', 'webp')).toBe(true);
      expect(isPureCanvasConvertible('jpeg', 'bmp')).toBe(true);
      expect(isPureCanvasConvertible('bmp', 'png')).toBe(true);
      expect(isPureCanvasConvertible('png', 'mp4')).toBe(false);
    });

    it('encodes synthetic RGBA image data to valid 24-bit Windows BMP', () => {
      const width = 4;
      const height = 2;
      // 4x2 RGBA pixels = 32 bytes
      const rgba = new Uint8ClampedArray(width * height * 4);
      // Pixel 0,0: Red (255, 0, 0, 255)
      rgba[0] = 255;
      rgba[1] = 0;
      rgba[2] = 0;
      rgba[3] = 255;
      // Pixel 1,0: Green (0, 255, 0, 255)
      rgba[4] = 0;
      rgba[5] = 255;
      rgba[6] = 0;
      rgba[7] = 255;

      const bmpBytes = encodeBmpFromImageData({ width, height, data: rgba });
      expect(bmpBytes).toBeInstanceOf(Uint8Array);

      // Verify BMP file header
      const view = new DataView(bmpBytes.buffer, bmpBytes.byteOffset, bmpBytes.byteLength);
      expect(view.getUint8(0)).toBe(0x42); // 'B'
      expect(view.getUint8(1)).toBe(0x4d); // 'M'
      expect(view.getUint32(2, true)).toBe(bmpBytes.length); // Total file size
      expect(view.getUint32(10, true)).toBe(54); // Pixel array offset (14 + 40)

      // Verify BITMAPINFOHEADER
      expect(view.getUint32(14, true)).toBe(40); // DIB header size
      expect(view.getInt32(18, true)).toBe(width);
      expect(view.getInt32(22, true)).toBe(height);
      expect(view.getInt16(26, true)).toBe(1); // 1 plane
      expect(view.getUint16(28, true)).toBe(24); // 24-bit RGB
    });

    it('fails closed and validates input parameters for BMP encoder', () => {
      expect(() =>
        encodeBmpFromImageData({ width: 0, height: 10, data: new Uint8Array(10) })
      ).toThrow(/Invalid image dimensions/);
      expect(() =>
        encodeBmpFromImageData({ width: 10, height: 0, data: new Uint8Array(10) })
      ).toThrow(/Invalid image dimensions/);
    });
  });

  // ==========================================================================
  // 6. Tier Router & Probing
  // ==========================================================================
  describe('Tier Capability Router (tier-router.ts)', () => {
    it('validates Wasm SIMD capability via bytecode probe without crashing', () => {
      const simdSupported = checkWasmSimdSupport();
      expect(typeof simdSupported).toBe('boolean');
    });

    it('probes edge capabilities deterministically', async () => {
      const caps = await probeEdgeCapabilities();
      expect(caps).toHaveProperty('hasWasmSimd');
      expect(caps).toHaveProperty('hasOpfsSyncAccess');
      expect(caps).toHaveProperty('hardwareConcurrency');
      expect(caps).toHaveProperty('hasCanvas');
      expect(Array.isArray(caps.supportedVideoEncoders)).toBe(true);
    });

    it('routes structured data pairs to the server data engine (Cloud L4)', () => {
      const res = resolveConversionTier('csv', 'json', 5000);
      expect(res.tier).toBe('L4');
      expect(res.tierName).toBe('Cloud');
      expect(res.isClientEdge).toBe(false);
    });

    it('sends STEP and IGES to the server, whose B-rep kernel is the only reader of them', () => {
      for (const [source, target] of [['step', 'stl'], ['stp', 'obj'], ['iges', 'stl'], ['igs', 'obj'], ['step', 'iges']]) {
        const res = resolveConversionTier(source, target, 150000);
        expect(res.tier, `${source} to ${target}`).toBe('L4');
        expect(res.isClientEdge, `${source} to ${target}`).toBe(false);
      }
    });

    it('routes pure Audio pairs to Level 0 (Instant)', () => {
      const res = resolveConversionTier('wav', 'wav', 44100);
      expect(res.tier).toBe('L0');
      expect(res.tierName).toBe('Edge L0 (Instant)');
      expect(res.isClientEdge).toBe(true);
    });

    it('routes Canvas format pairs based on hasCanvas capability', () => {
      const resWithCanvas = resolveConversionTier('png', 'webp', 1000, {}, { hasCanvas: true });
      expect(resWithCanvas.tier).toBe('L0');
      expect(resWithCanvas.tierName).toBe('Edge L0 (Instant)');
      expect(resWithCanvas.isClientEdge).toBe(true);

      const resWithoutCanvas = resolveConversionTier('png', 'webp', 1000, {}, { hasCanvas: false });
      expect(resWithoutCanvas.tier).toBe('L4');
      expect(resWithoutCanvas.isClientEdge).toBe(false);
    });

    it('routes OCR tasks to Level 2 (SIMD Wasm)', () => {
      const res = resolveConversionTier('png', 'pdf', 50000, { ocrEnabled: true });
      expect(res.tier).toBe('L2');
      expect(res.tierName).toBe('Edge L2 (SIMD Wasm)');
      expect(res.isClientEdge).toBe(true);
    });

    it('routes user opt-out clientEdgeMode: false directly to Cloud L4', () => {
      const res = resolveConversionTier('csv', 'json', 1000, { clientEdgeMode: false });
      expect(res.tier).toBe('L4');
      expect(res.tierName).toBe('Cloud');
      expect(res.isClientEdge).toBe(false);
    });

    it('routes files > 100MB to L3 OPFS when available, or L4 when unavailable', () => {
      const largeSize = 250 * 1024 * 1024; // 250 MB
      const opfsAvailable = resolveConversionTier('csv', 'tsv', largeSize, {}, {
        hasOpfsSyncAccess: true,
      });
      expect(opfsAvailable.tier).toBe('L3');
      expect(opfsAvailable.tierName).toBe('Edge L3 (OPFS Stream)');
      expect(opfsAvailable.isClientEdge).toBe(true);

      const opfsUnavailable = resolveConversionTier('csv', 'tsv', largeSize, {}, {
        hasOpfsSyncAccess: false,
      });
      expect(opfsUnavailable.tier).toBe('L4');
      expect(opfsUnavailable.tierName).toBe('Cloud');
      expect(opfsUnavailable.isClientEdge).toBe(false);
    });
  });

  // ==========================================================================
  // 7. Client Converter & Queue Integration
  // ==========================================================================
  describe('Client Converter Integration (client-converter.ts)', () => {
    it('takes the file size limit from the plan of the viewer, whatever the browser supports', () => {
      vi.stubGlobal('window', {});
      vi.stubGlobal('navigator', { storage: { getDirectory: async () => ({}) } });
      try {
        expect(getViewerMaxFileBytes()).toBe(PLAN_MAX_FILE_BYTES.anonymous);
        setViewerPlan('paid');
        expect(getViewerMaxFileBytes()).toBe(PLAN_MAX_FILE_BYTES.paid);
      } finally {
        setViewerPlan('anonymous');
        vi.unstubAllGlobals();
      }
    });

    it('leaves structured data conversion to the server: tryProcessClientEdge converts nothing', async () => {
      // Mock File and window in test environment
      const csvContent = 'name,score\nAda,100\nGrace,99';
      const file = new File([csvContent], 'scores.csv', { type: 'text/csv' });

      // Mock window and URL.createObjectURL
      (globalThis as any).window = globalThis;
      const fakeUrl = 'blob:http://localhost:3000/mock-uuid';
      const createObjectURLMock = vi.fn().mockReturnValue(fakeUrl);
      (globalThis as any).URL.createObjectURL = createObjectURLMock;

      const queueItem: ConversionQueueItem = {
        id: 'test-1',
        file,
        name: 'scores.csv',
        size: file.size,
        sourceFormat: 'csv',
        targetFormat: 'json',
        status: 'ready',
        progress: 0,
        options: { clientEdgeMode: true },
      };

      const onProgress = vi.fn();
      const edgeRes = await tryProcessClientEdge(queueItem, onProgress);

      expect(edgeRes).toBeNull();
      expect(createObjectURLMock).not.toHaveBeenCalled();
      expect(onProgress).not.toHaveBeenCalled();
    });

    it('blocks a structured data conversion in client-only mode instead of uploading it without consent', async () => {
      (globalThis as any).window = globalThis;
      const fetchSpy = vi.fn();
      (globalThis as any).fetch = fetchSpy;

      const corruptFile = new File(['{"unclosed: json'], 'corrupt.json', { type: 'application/json' });
      const queueItem: ConversionQueueItem = {
        id: 'test-corrupt',
        file: corruptFile,
        name: 'corrupt.json',
        size: corruptFile.size,
        sourceFormat: 'json',
        targetFormat: 'csv',
        status: 'ready',
        progress: 0,
        options: { clientEdgeMode: true },
      };

      const onError = vi.fn();
      await executeItemConversion(queueItem, { onProgress: vi.fn(), onSuccess: vi.fn(), onError });

      expect(onError).toHaveBeenCalledWith({ code: 'clientOnlyBlocked', source: 'JSON', target: 'CSV' });
      // Crucial: Must NEVER make an unconsented network fetch to server when the client edge cannot convert!
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });
});
