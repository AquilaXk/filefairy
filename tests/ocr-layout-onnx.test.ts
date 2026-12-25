import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { analyzeDocumentLayout, analyzeDocumentLayoutWithRegions, type DlaBoundingBox } from '../src/lib/conversions/dla-engine';
import {
  buildLayoutImageTensor,
  buildLayoutImageUint8Tensor,
  detectLayoutOnnxInput,
  HERON_LAYOUT_LABELS,
  loadOnnxLayoutConfig,
  mapHeronLabelToDlaBlockType,
  mapLearnedLabelToDlaBlockType,
  ONNX_LAYOUT_CONFIG_FILE,
  ONNX_LAYOUT_MAX_CONFIG_BYTES,
  ONNX_LAYOUT_MAX_DETECTIONS,
  ONNX_LAYOUT_MODEL_DIR_ENV,
  ONNX_LAYOUT_MODEL_FILE,
  ONNX_LAYOUT_MODEL_PROVENANCE,
  ONNX_LAYOUT_PREPROCESSOR_FILE,
  postprocessLayoutDetections,
  prepareOnnxLayoutInput,
  releaseOnnxLayoutSessions,
  type LearnedLayoutRegion,
} from '../src/lib/conversions/ocr-layout-onnx';
import {
  checkedLayoutResult,
  detectPageLayoutWithOnnxHelper,
  ONNX_LAYOUT_SWITCH_ENV,
  onnxLayoutEnabled,
  onnxLayoutUnavailableReason,
  OnnxLayoutFailedError,
  OnnxLayoutPool,
  OnnxLayoutUnavailableError,
  resetOnnxLayoutErrorLogLimiter,
  tryDetectPageLayoutWithOnnx,
} from '../src/lib/conversions/ocr-layout-onnx-helper';
import { spyOnServerLog } from './helpers/log-capture';

/**
 * Real `onnxruntime-node` inference tests for the opt-in learned OCR layout tier (policy decision 548).
 * Synthesizes valid ONNX protobuf graphs matching the exact `docling-project/docling-layout-heron-onnx`
 * tensor contract (`images: float32[1,3,H,W]`, `orig_target_sizes: int64[1,2]` -> `[labels, boxes, scores]`)
 * and executes them through the real native `onnxruntime-node` engine both in-process and inside the
 * sandboxed `ocr-layout-onnx-child` subprocess without mocking `onnxruntime-node`.
 */

const HERON_CONFIG_JSON = {
  architectures: ['RTDetrV2ForObjectDetection'],
  model_type: 'rt_detr_v2',
  id2label: Object.fromEntries(HERON_LAYOUT_LABELS.map((label, idx) => [String(idx), label])),
};

const HERON_PREPROCESSOR_JSON = {
  do_convert_annotations: true,
  do_normalize: false,
  do_pad: false,
  do_rescale: false,
  do_resize: true,
  format: 'coco_detection',
  image_mean: [0.485, 0.456, 0.406],
  image_processor_type: 'RTDetrImageProcessor',
  image_std: [0.229, 0.224, 0.225],
  pad_size: null,
  resample: 2,
  rescale_factor: 1 / 255,
  size: { height: 64, width: 64 },
};

// Minimal ONNX protobuf wire encoder for generating real executable ONNX test graphs.
function encodeVarint(n: number | bigint): Buffer {
  const out: number[] = [];
  let v = BigInt(n);
  if (v < 0n) v = (1n << 64n) + v;
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return Buffer.from(out);
}

const pbTag = (field: number, wire: number) => encodeVarint((field << 3) | wire);
const pbBytes = (field: number, b: Buffer) => Buffer.concat([pbTag(field, 2), encodeVarint(b.length), b]);
const pbStr = (field: number, s: string) => pbBytes(field, Buffer.from(s, 'utf8'));
const pbInt = (field: number, n: number | bigint) => Buffer.concat([pbTag(field, 0), encodeVarint(n)]);

function float32Raw(values: readonly number[]): Buffer {
  const buf = Buffer.alloc(values.length * 4);
  for (let i = 0; i < values.length; i++) buf.writeFloatLE(values[i], i * 4);
  return buf;
}

function int64Raw(values: readonly number[]): Buffer {
  const buf = Buffer.alloc(values.length * 8);
  for (let i = 0; i < values.length; i++) buf.writeBigInt64LE(BigInt(values[i]), i * 8);
  return buf;
}

function onnxTensor(name: string, dtype: number, dims: readonly number[], raw: Buffer): Buffer {
  return Buffer.concat([...dims.map((d) => pbInt(1, d)), pbInt(2, dtype), pbStr(8, name), pbBytes(9, raw)]);
}

function onnxValueInfo(name: string, dtype: number, dims: readonly number[]): Buffer {
  const shape = Buffer.concat(dims.map((d) => pbBytes(1, pbInt(1, d))));
  const tensorType = Buffer.concat([pbInt(1, dtype), pbBytes(2, shape)]);
  return Buffer.concat([pbStr(1, name), pbBytes(2, pbBytes(1, tensorType))]);
}

function onnxNode(opType: string, inputs: readonly string[], outputs: readonly string[], attrs: readonly Buffer[] = []): Buffer {
  return pbBytes(
    1,
    Buffer.concat([...inputs.map((s) => pbStr(1, s)), ...outputs.map((s) => pbStr(2, s)), pbStr(4, opType), ...attrs])
  );
}

function onnxAttrInt(name: string, value: number): Buffer {
  return pbBytes(5, Buffer.concat([pbStr(1, name), pbInt(3, value), pbInt(20, 2)]));
}

/**
 * Builds a valid ONNX protobuf model matching the real `docling-layout-heron-onnx` I/O signature:
 * - Inputs: `images: uint8[1, 3, inputSize, inputSize]` (default, matching real `docling-layout-heron-onnx` `model.onnx`)
 *   or `float32[1, 3, inputSize, inputSize]`, plus `orig_target_sizes: int64[1, 2]` (`[W, H]`).
 * - Outputs: `labels: int64[1, N]`, `boxes: float32[1, N, 4]` (scaled by `[W, H, W, H]`),
 *   `scores: float32[1, N]` (shifted by `imageMean * scoreGain` so input pixel changes affect output scores).
 */
function buildHeronSignatureOnnxModel(spec: {
  inputSize: number;
  labels: readonly number[];
  normBoxes: readonly number[];
  baseScores: readonly number[];
  scoreGain?: number;
  imageDtype?: 'uint8' | 'float32';
}): Buffer {
  const n = spec.labels.length;
  const gain = spec.scoreGain ?? 0;
  const isUint8 = (spec.imageDtype ?? 'uint8') === 'uint8';
  const imageCast = isUint8 ? [onnxNode('Cast', ['images'], ['images_f'], [onnxAttrInt('to', 1)])] : [];
  const imageInputForMean = isUint8 ? 'images_f' : 'images';
  const graph = Buffer.concat([
    ...imageCast,
    onnxNode('ReduceMean', [imageInputForMean], ['img_mean'], [onnxAttrInt('keepdims', 0)]),
    onnxNode('Mul', ['img_mean', 'c_gain'], ['score_delta']),
    onnxNode('Cast', ['orig_target_sizes'], ['sizes_f'], [onnxAttrInt('to', 1)]),
    onnxNode('Concat', ['sizes_f', 'sizes_f'], ['sizes_4'], [onnxAttrInt('axis', 1)]),
    onnxNode('Unsqueeze', ['sizes_4', 'c_axis1'], ['sizes_3d']),
    onnxNode('Mul', ['c_norm_boxes', 'sizes_3d'], ['boxes']),
    onnxNode('Add', ['c_scores', 'score_delta'], ['scores']),
    onnxNode('Identity', ['c_labels'], ['labels']),
    pbStr(2, 'heron_test_graph'),
    pbBytes(5, onnxTensor('c_labels', 7, [1, n], int64Raw(spec.labels))),
    pbBytes(5, onnxTensor('c_norm_boxes', 1, [1, n, 4], float32Raw(spec.normBoxes))),
    pbBytes(5, onnxTensor('c_scores', 1, [1, n], float32Raw(spec.baseScores))),
    pbBytes(5, onnxTensor('c_gain', 1, [1], float32Raw([gain]))),
    pbBytes(5, onnxTensor('c_axis1', 7, [1], int64Raw([1]))),
    pbBytes(11, onnxValueInfo('images', isUint8 ? 2 : 1, [1, 3, spec.inputSize, spec.inputSize])),
    pbBytes(11, onnxValueInfo('orig_target_sizes', 7, [1, 2])),
    pbBytes(12, onnxValueInfo('labels', 7, [1, n])),
    pbBytes(12, onnxValueInfo('boxes', 1, [1, n, 4])),
    pbBytes(12, onnxValueInfo('scores', 1, [1, n])),
  ]);
  const opset = Buffer.concat([pbStr(1, ''), pbInt(2, 13)]);
  return Buffer.concat([pbInt(1, 7), pbBytes(7, graph), pbBytes(8, opset)]);
}

const tempDirs: string[] = [];
const activePools: OnnxLayoutPool[] = [];

function createModelDir(options: {
  modelBuffer?: Buffer;
  config?: unknown;
  preprocessor?: unknown;
} = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-ocr-layout-test-'));
  tempDirs.push(dir);
  if (options.modelBuffer !== undefined) {
    fs.writeFileSync(path.join(dir, ONNX_LAYOUT_MODEL_FILE), options.modelBuffer);
  }
  if (options.config !== undefined) {
    fs.writeFileSync(path.join(dir, ONNX_LAYOUT_CONFIG_FILE), JSON.stringify(options.config));
  }
  if (options.preprocessor !== undefined) {
    fs.writeFileSync(path.join(dir, ONNX_LAYOUT_PREPROCESSOR_FILE), JSON.stringify(options.preprocessor));
  }
  return dir;
}

async function createSolidPng(width: number, height: number, rgb: { r: number; g: number; b: number }): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: rgb } }).png().toBuffer();
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const pool of activePools.splice(0)) pool.shutdown();
});

afterAll(async () => {
  await releaseOnnxLayoutSessions();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('learned OCR layout config, preprocessing, and label mapping', () => {
  it('maps every Heron label exhaustively to a valid DLA block type and defaults unknown labels to paragraph', () => {
    expect(HERON_LAYOUT_LABELS).toHaveLength(17);
    expect(mapHeronLabelToDlaBlockType('page_header')).toBe('header');
    expect(mapHeronLabelToDlaBlockType('page_footer')).toBe('footer');
    expect(mapHeronLabelToDlaBlockType('footnote')).toBe('footer');
    expect(mapHeronLabelToDlaBlockType('title')).toBe('heading');
    expect(mapHeronLabelToDlaBlockType('section_header')).toBe('heading');
    expect(mapHeronLabelToDlaBlockType('list_item')).toBe('list_item');
    expect(mapHeronLabelToDlaBlockType('table')).toBe('table');
    expect(mapHeronLabelToDlaBlockType('picture')).toBe('figure');
    expect(mapHeronLabelToDlaBlockType('caption')).toBe('caption');
    expect(mapHeronLabelToDlaBlockType('text')).toBe('paragraph');
    expect(mapLearnedLabelToDlaBlockType('Section-Header')).toBe('heading');
    expect(mapLearnedLabelToDlaBlockType('unrecognized_custom_block')).toBe('paragraph');
  });

  it('enforces strict bounds when loading config.json and preprocessor_config.json', () => {
    const missingDir = createModelDir({ config: HERON_CONFIG_JSON });
    expect(() => loadOnnxLayoutConfig(missingDir)).toThrow(/preprocessor_config\.json/);

    const oversizeDir = createModelDir({ config: HERON_CONFIG_JSON, preprocessor: HERON_PREPROCESSOR_JSON });
    fs.writeFileSync(path.join(oversizeDir, ONNX_LAYOUT_CONFIG_FILE), ' '.repeat(ONNX_LAYOUT_MAX_CONFIG_BYTES + 16));
    expect(() => loadOnnxLayoutConfig(oversizeDir)).toThrow(/exceeds/);

    const badSizeDir = createModelDir({
      config: HERON_CONFIG_JSON,
      preprocessor: { ...HERON_PREPROCESSOR_JSON, size: { width: 16, height: 640 } },
    });
    expect(() => loadOnnxLayoutConfig(badSizeDir)).toThrow(/input size/);

    const zeroStdDir = createModelDir({
      config: HERON_CONFIG_JSON,
      preprocessor: { ...HERON_PREPROCESSOR_JSON, do_normalize: true, image_std: [0.229, 0, 0.225] },
    });
    expect(() => loadOnnxLayoutConfig(zeroStdDir)).toThrow(/image_std/);
  });

  it('builds NCHW uint8 and float32 tensors honoring do_rescale and do_normalize', () => {
    const rgb = new Uint8Array([100, 150, 200, 50, 100, 150]); // 2x1 pixels
    const uint8Tensor = buildLayoutImageUint8Tensor(rgb, 2, 1);
    expect([...uint8Tensor]).toEqual([100, 50, 150, 100, 200, 150]);

    const rawTensor = buildLayoutImageTensor(rgb, 2, 1, {
      width: 2,
      height: 1,
      doRescale: false,
      rescaleFactor: 1 / 255,
      doNormalize: false,
      imageMean: [0.485, 0.456, 0.406],
      imageStd: [0.229, 0.224, 0.225],
    });
    expect([...rawTensor]).toEqual([100, 50, 150, 100, 200, 150]);

    const normTensor = buildLayoutImageTensor(rgb, 2, 1, {
      width: 2,
      height: 1,
      doRescale: true,
      rescaleFactor: 1 / 255,
      doNormalize: true,
      imageMean: [0.5, 0.5, 0.5],
      imageStd: [0.5, 0.5, 0.5],
    });
    expect(normTensor[0]).toBeCloseTo((100 / 255 - 0.5) / 0.5, 5);
    expect(normTensor[2]).toBeCloseTo((150 / 255 - 0.5) / 0.5, 5);
    expect(normTensor[4]).toBeCloseTo((200 / 255 - 0.5) / 0.5, 5);
  });

  it('applies score filtering, clamping, unknown-label filtering, class-aware NMS, and max-detection cap', () => {
    const regions = postprocessLayoutDetections(
      {
        labels: [10n, 10n, 9n, 99n, 8n, 6n],
        scores: [0.91, 0.82, 0.25, 0.99, 0.77, 0.88],
        boxes: [
          -20, 10, 420, 110, // title #1 (clamped to x=0)
          5, 12, 415, 108, // title #2 overlapping title #1 (suppressed by class-aware NMS)
          10, 200, 300, 260, // text below 0.3 threshold (dropped)
          10, 200, 300, 260, // unknown label 99 (dropped)
          10, 300, 9999, 500, // table clamped to page width 800
          10, 300, 780, 500, // picture overlapping table (different class -> kept)
        ],
      },
      {
        width: 800,
        height: 1000,
        id2label: HERON_CONFIG_JSON.id2label,
        scoreThreshold: 0.3,
        iouThreshold: 0.5,
      }
    );
    expect(regions.map((r) => r.label)).toEqual(['title', 'picture', 'table']);
    expect(regions[0].bbox).toEqual({ x: 0, y: 10, width: 420, height: 100 });
    expect(regions[2].bbox).toEqual({ x: 10, y: 300, width: 790, height: 200 });

    const manyLabels = Array.from({ length: ONNX_LAYOUT_MAX_DETECTIONS + 40 }, () => 9);
    const manyScores = manyLabels.map((_, idx) => 0.99 - idx * 0.0005);
    const manyBoxes = manyLabels.flatMap((_, idx) => [idx * 2, 0, idx * 2 + 1.5, 10]);
    const capped = postprocessLayoutDetections(
      { labels: manyLabels, scores: manyScores, boxes: manyBoxes },
      { width: 2000, height: 1000, id2label: HERON_CONFIG_JSON.id2label, scoreThreshold: 0.1 }
    );
    expect(capped).toHaveLength(ONNX_LAYOUT_MAX_DETECTIONS);
  });
});

describe('real onnxruntime-node inference and sandboxed helper execution', () => {
  it.each(['uint8', 'float32'] as const)(
    'runs real onnxruntime-node CPU inference on a %s Heron-signature ONNX model and reflects pixel changes',
    async (imageDtype) => {
      const modelBuffer = buildHeronSignatureOnnxModel({
        inputSize: 64,
        imageDtype,
        labels: [5, 10, 8, 9, 4], // page_header, title, table, text, page_footer
        normBoxes: [
          0.05, 0.01, 0.95, 0.06,
          0.1, 0.08, 0.9, 0.16,
          0.1, 0.25, 0.9, 0.55,
          0.1, 0.6, 0.9, 0.85,
          0.05, 0.92, 0.95, 0.98,
        ],
        baseScores: [0.5, 0.6, 0.55, 0.45, 0.52],
        scoreGain: 0.001, // bright image (200) adds +0.20; dark image (10) adds +0.01
      });
      const modelDir = createModelDir({
        modelBuffer,
        config: HERON_CONFIG_JSON,
        preprocessor: HERON_PREPROCESSOR_JSON,
      });

      const brightPng = await createSolidPng(1000, 1400, { r: 200, g: 200, b: 200 });
      const darkPng = await createSolidPng(1000, 1400, { r: 10, g: 10, b: 10 });

      const brightInput = await prepareOnnxLayoutInput(brightPng, { modelDir });
      const darkInput = await prepareOnnxLayoutInput(darkPng, { modelDir });
      expect(brightInput.width).toBe(1000);
      expect(brightInput.height).toBe(1400);
      expect(brightInput.inputWidth).toBe(64);
      expect(brightInput.inputHeight).toBe(64);

      const brightResult = await detectLayoutOnnxInput(brightInput, { modelDir, threads: 1, scoreThreshold: 0.3 });
      const darkResult = await detectLayoutOnnxInput(darkInput, { modelDir, threads: 1, scoreThreshold: 0.3 });

      expect(brightResult.regions).toHaveLength(5);
      const brightTitle = brightResult.regions.find((r) => r.label === 'title')!;
      const darkTitle = darkResult.regions.find((r) => r.label === 'title')!;
      expect(brightTitle.blockType).toBe('heading');
      expect(brightTitle.bbox.x).toBeCloseTo(100, 1);
      expect(brightTitle.bbox.y).toBeCloseTo(112, 1);
      expect(brightTitle.bbox.width).toBeCloseTo(800, 1);
      expect(brightTitle.bbox.height).toBeCloseTo(112, 1);
      // Score actually came from real ONNX graph execution over the input pixels:
      expect(brightTitle.score).toBeCloseTo(0.8, 3);
      expect(darkTitle.score).toBeCloseTo(0.61, 3);
    }
  );

  it('stays switched off by default and runs real inference inside the sandboxed child helper when opted in', async () => {
    expect(onnxLayoutEnabled()).toBe(false);
    expect(onnxLayoutUnavailableReason('/nonexistent')?.reason).toBe('switched-off');

    const samplePng = await createSolidPng(800, 1000, { r: 240, g: 240, b: 240 });
    await expect(detectPageLayoutWithOnnxHelper(samplePng)).rejects.toThrow(OnnxLayoutUnavailableError);
    expect(await tryDetectPageLayoutWithOnnx(samplePng)).toBeNull();

    const modelBuffer = buildHeronSignatureOnnxModel({
      inputSize: 64,
      labels: [10, 9, 6],
      normBoxes: [
        0.1, 0.05, 0.9, 0.15,
        0.1, 0.2, 0.45, 0.7,
        0.55, 0.2, 0.9, 0.6,
      ],
      baseScores: [0.92, 0.88, 0.81],
    });
    const modelDir = createModelDir({
      modelBuffer,
      config: HERON_CONFIG_JSON,
      preprocessor: HERON_PREPROCESSOR_JSON,
    });

    vi.stubEnv(ONNX_LAYOUT_SWITCH_ENV, 'auto');
    vi.stubEnv(ONNX_LAYOUT_MODEL_DIR_ENV, modelDir);
    expect(onnxLayoutEnabled()).toBe(true);
    expect(onnxLayoutUnavailableReason(modelDir)).toBeNull();

    const pool = new OnnxLayoutPool({ plan: { helpers: 1, threads: 1 }, modelDir, maxPagesPerHelper: 2 });
    activePools.push(pool);

    const result = await detectPageLayoutWithOnnxHelper(samplePng, { modelDir, scoreThreshold: 0.3 }, pool);
    expect(result.width).toBe(800);
    expect(result.height).toBe(1000);
    expect(result.regions.map((r) => ({ label: r.label, blockType: r.blockType }))).toEqual([
      { label: 'title', blockType: 'heading' },
      { label: 'text', blockType: 'paragraph' },
      { label: 'picture', blockType: 'figure' },
    ]);
    expect(pool.size).toBe(1);

    // Second page reuses the warm helper, third page triggers recycle after maxPagesPerHelper=2.
    const second = await tryDetectPageLayoutWithOnnx(samplePng, { modelDir }, pool);
    expect(second).toHaveLength(3);

    // Already-aborted signal rejects immediately rather than waiting on helper boot.
    const aborted = new AbortController();
    aborted.abort(new Error('cancelled'));
    await expect(tryDetectPageLayoutWithOnnx(samplePng, { modelDir, signal: aborted.signal }, pool)).rejects.toThrow('cancelled');

    pool.shutdown();
    expect(pool.size).toBe(0);
  }, 30_000);

  it('rejects untrusted child replies with out-of-range scores, boxes outside page, or unknown block types', () => {
    expect(() => checkedLayoutResult(null, 800, 1000)).toThrow(OnnxLayoutFailedError);
    expect(() =>
      checkedLayoutResult(
        { regions: [{ label: 'title', blockType: 'heading', score: 1.5, bbox: { x: 0, y: 0, width: 10, height: 10 } }] },
        800,
        1000
      )
    ).toThrow(/score out of range/);
    expect(() =>
      checkedLayoutResult(
        { regions: [{ label: 'title', blockType: 'heading', score: 0.9, bbox: { x: 750, y: 0, width: 100, height: 10 } }] },
        800,
        1000
      )
    ).toThrow(/box outside page/);
    expect(() =>
      checkedLayoutResult(
        { regions: [{ label: 'title', blockType: 'invalid_kind', score: 0.9, bbox: { x: 0, y: 0, width: 10, height: 10 } }] },
        800,
        1000
      )
    ).toThrow(/block type/);
  });
});

describe('DLA fusion with learned layout regions and provenance pins', () => {
  it('fuses learned regions with OCR boxes in topological column order and preserves orphan boxes', () => {
    const boxes: DlaBoundingBox[] = [
      { x: 40, y: 15, width: 200, height: 18, text: 'Quarterly Report', confidence: 0.95 },
      { x: 40, y: 110, width: 300, height: 22, text: 'Executive Summary', confidence: 0.94 },
      { x: 40, y: 160, width: 320, height: 20, text: 'Left column body text.', confidence: 0.91 },
      { x: 440, y: 120, width: 300, height: 20, text: 'Col A | Col B', confidence: 0.89 },
      { x: 440, y: 420, width: 220, height: 18, text: 'Orphan note text', confidence: 0.86 },
      { x: 40, y: 950, width: 120, height: 16, text: 'Page 1', confidence: 0.97 },
    ];
    const regions: LearnedLayoutRegion[] = [
      { label: 'page_footer', blockType: 'footer', score: 0.9, bbox: { x: 20, y: 940, width: 760, height: 45 } },
      { label: 'table', blockType: 'table', score: 0.88, bbox: { x: 420, y: 100, width: 340, height: 140 } },
      { label: 'picture', blockType: 'figure', score: 0.84, bbox: { x: 420, y: 260, width: 340, height: 120 } },
      { label: 'text', blockType: 'paragraph', score: 0.92, bbox: { x: 30, y: 150, width: 340, height: 100 } },
      { label: 'title', blockType: 'heading', score: 0.95, bbox: { x: 30, y: 100, width: 340, height: 45 } },
      { label: 'page_header', blockType: 'header', score: 0.93, bbox: { x: 20, y: 10, width: 760, height: 35 } },
    ];

    const fused = analyzeDocumentLayoutWithRegions(boxes, 800, 1000, regions);
    expect(fused.columnCount).toBe(2);
    expect(fused.blocks.map((b) => ({ type: b.type, text: b.text, order: b.readingOrder }))).toEqual([
      { type: 'header', text: 'Quarterly Report', order: 1 },
      { type: 'heading', text: 'Executive Summary', order: 2 },
      { type: 'paragraph', text: 'Left column body text.', order: 3 },
      { type: 'table', text: 'Col A | Col B', order: 4 },
      { type: 'figure', text: '', order: 5 },
      { type: 'paragraph', text: 'Orphan note text', order: 6 },
      { type: 'footer', text: 'Page 1', order: 7 },
    ]);
    expect(fused.fullText).toBe(
      'Quarterly Report\n\nExecutive Summary\n\nLeft column body text.\n\nCol A | Col B\n\nOrphan note text\n\nPage 1'
    );

    // Empty learned region list falls back identically to analyzeDocumentLayout.
    expect(analyzeDocumentLayoutWithRegions(boxes, 800, 1000, [])).toEqual(analyzeDocumentLayout(boxes, 800, 1000));
  });

  it('preserves two-column reading order below a full-width title and suppresses duplicate empty figures', () => {
    const boxes: DlaBoundingBox[] = [
      { x: 80, y: 38, width: 290, height: 16, text: 'Journal Header', confidence: 0.95 },
      { x: 120, y: 104, width: 780, height: 32, text: 'Full-Width Paper Title', confidence: 0.97 },
      { x: 340, y: 156, width: 320, height: 16, text: 'Alice Smith and Bob Jones', confidence: 0.94 },
      { x: 80, y: 222, width: 150, height: 18, text: '1. Introduction', confidence: 0.96 },
      { x: 80, y: 270, width: 390, height: 90, text: 'Left column paragraph one.', confidence: 0.93 },
      { x: 80, y: 410, width: 370, height: 90, text: 'Left column paragraph two.', confidence: 0.92 },
      { x: 540, y: 222, width: 240, height: 22, text: '2. Results', confidence: 0.96 },
      { x: 540, y: 508, width: 320, height: 16, text: 'Figure 1: Curve.', confidence: 0.95 },
      { x: 540, y: 585, width: 370, height: 150, text: 'Method | mAP', confidence: 0.94 },
      { x: 80, y: 800, width: 840, height: 80, text: 'Full-width summary table.', confidence: 0.91 },
      { x: 480, y: 1338, width: 42, height: 15, text: 'Page 1', confidence: 0.98 },
    ];
    const regions: LearnedLayoutRegion[] = [
      { label: 'page_header', blockType: 'header', score: 0.94, bbox: { x: 79, y: 38, width: 295, height: 16 } },
      { label: 'section_header', blockType: 'heading', score: 0.95, bbox: { x: 119, y: 103, width: 795, height: 34 } },
      { label: 'text', blockType: 'paragraph', score: 0.89, bbox: { x: 339, y: 156, width: 326, height: 16 } },
      { label: 'section_header', blockType: 'heading', score: 0.96, bbox: { x: 81, y: 222, width: 152, height: 18 } },
      { label: 'text', blockType: 'paragraph', score: 0.99, bbox: { x: 79, y: 266, width: 395, height: 102 } },
      { label: 'text', blockType: 'paragraph', score: 0.99, bbox: { x: 79, y: 406, width: 371, height: 102 } },
      { label: 'section_header', blockType: 'heading', score: 0.96, bbox: { x: 539, y: 222, width: 245, height: 23 } },
      { label: 'picture', blockType: 'figure', score: 0.99, bbox: { x: 539, y: 268, width: 381, height: 223 } },
      { label: 'caption', blockType: 'caption', score: 0.96, bbox: { x: 539, y: 507, width: 322, height: 16 } },
      { label: 'table', blockType: 'table', score: 0.99, bbox: { x: 538, y: 578, width: 383, height: 163 } },
      // Lower-confidence duplicate picture overlapping the exact same table box should not emit a phantom figure:
      { label: 'picture', blockType: 'figure', score: 0.34, bbox: { x: 540, y: 580, width: 380, height: 160 } },
      { label: 'table', blockType: 'table', score: 0.95, bbox: { x: 78, y: 795, width: 844, height: 90 } },
      { label: 'page_footer', blockType: 'footer', score: 0.95, bbox: { x: 479, y: 1338, width: 42, height: 15 } },
    ];

    const fused = analyzeDocumentLayoutWithRegions(boxes, 1000, 1400, regions);
    expect(fused.columnCount).toBe(2);
    expect(fused.blocks.map((b) => ({ type: b.type, text: b.text }))).toEqual([
      { type: 'header', text: 'Journal Header' },
      { type: 'heading', text: 'Full-Width Paper Title' },
      { type: 'paragraph', text: 'Alice Smith and Bob Jones' },
      { type: 'heading', text: '1. Introduction' },
      { type: 'paragraph', text: 'Left column paragraph one.' },
      { type: 'paragraph', text: 'Left column paragraph two.' },
      { type: 'heading', text: '2. Results' },
      { type: 'figure', text: '' },
      { type: 'caption', text: 'Figure 1: Curve.' },
      { type: 'table', text: 'Method | mAP' },
      { type: 'table', text: 'Full-width summary table.' },
      { type: 'footer', text: 'Page 1' },
    ]);
  });

  it('keeps installer script pins synchronized with ONNX_LAYOUT_MODEL_PROVENANCE', () => {
    const script = fs.readFileSync(path.resolve(__dirname, '..', 'scripts', 'install-onnx-layout-model.sh'), 'utf8');
    expect(script).toContain(`HF_REPO="${ONNX_LAYOUT_MODEL_PROVENANCE.repoId}"`);
    expect(script).toContain(`HF_REVISION="${ONNX_LAYOUT_MODEL_PROVENANCE.revision}"`);
    expect(script).toContain(`MODEL_SHA256="${ONNX_LAYOUT_MODEL_PROVENANCE.files['model.onnx'].sha256}"`);
    expect(script).toContain(`CONFIG_SHA256="${ONNX_LAYOUT_MODEL_PROVENANCE.files['config.json'].sha256}"`);
    expect(script).toContain(`PREPROCESSOR_SHA256="${ONNX_LAYOUT_MODEL_PROVENANCE.files['preprocessor_config.json'].sha256}"`);
    expect(script).toContain('canonical-DocLayNet');
    expect(script).toContain('WordScape');
    expect(script).toContain('DocLayNet-v2');
  });

  it('logs rate-limited path-redacted warnings when tryDetectPageLayoutWithOnnx falls back', async () => {
    const prevSwitch = process.env[ONNX_LAYOUT_SWITCH_ENV];
    const prevDir = process.env[ONNX_LAYOUT_MODEL_DIR_ENV];
    process.env[ONNX_LAYOUT_SWITCH_ENV] = 'auto';
    process.env[ONNX_LAYOUT_MODEL_DIR_ENV] = '/secret/nonexistent/heron-model-dir';
    resetOnnxLayoutErrorLogLimiter();
    const warnSpy = spyOnServerLog('warn');
    try {
      const tinyPng = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#ffffff' } }).png().toBuffer();
      for (let i = 0; i < 8; i++) {
        expect(await tryDetectPageLayoutWithOnnx(tinyPng)).toBeNull();
      }
      // Rate-limited to 5 warnings per window, and host paths must be redacted.
      expect(warnSpy).toHaveBeenCalledTimes(5);
      const logged = String(warnSpy.mock.calls[0]?.[0] ?? '');
      expect(logged).toContain('[ocr-layout-onnx]');
      expect(logged).toContain('<path>');
      expect(logged).not.toContain('/secret/nonexistent');
    } finally {
      if (prevSwitch === undefined) delete process.env[ONNX_LAYOUT_SWITCH_ENV];
      else process.env[ONNX_LAYOUT_SWITCH_ENV] = prevSwitch;
      if (prevDir === undefined) delete process.env[ONNX_LAYOUT_MODEL_DIR_ENV];
      else process.env[ONNX_LAYOUT_MODEL_DIR_ENV] = prevDir;
      resetOnnxLayoutErrorLogLimiter();
    }
  });
});
