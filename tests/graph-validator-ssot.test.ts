import { describe, it, expect } from 'vitest';
import { validateJobGraph, linearTasksToJobGraph, JobGraphValidationError, type JobGraph } from '@/lib/jobs';
import { validateGraph as queueValidateGraph } from '@/lib/queue/graph';
import { GRAPH_OPERATIONS } from '@/lib/jobs/graph-operations';
import { JobGraphSchema } from '@/lib/api/contracts/schemas';
import { processGraphNodeJob } from '@/lib/queue/graph/node-executor';
import { FORMAT_REGISTRY, unsupportedPairGuidance } from '@/lib/registry';
import type { Job } from '@/lib/queue/bullmq-engine';
import type { ConversionJobData, ConversionJobResult } from '@/lib/types';

/**
 * A graph either validates into nodes the executor can run as written, or is rejected: no
 * operation alias reaches the executor, and no output format is filled in by the validator.
 */

function graph(nodes: Record<string, Record<string, unknown>>): JobGraph {
  return { nodes } as unknown as JobGraph;
}

function codes(g: JobGraph, options: Parameters<typeof validateJobGraph>[1] = {}): string[] {
  return validateJobGraph(g, options).errors.map((e) => e.code);
}

const upload = { op: 'import.upload', storageKey: 'uploads/u1/report.docx' };
const exportOf = (input: string) => ({ op: 'export.internal', input });
/** A second upload, so merge nodes have the two inputs they need. */
const pdfUpload = { op: 'import.upload', storageKey: 'uploads/u1/appendix.pdf' };
const MERGE_INPUTS = ['src', 'src2'];

describe('graph validator is the single source of truth', () => {
  it('serves the queue entry point from the same validator', () => {
    expect(queueValidateGraph).toBe(validateJobGraph);
  });

  it('advertises exactly the canonical operations in the API schema', () => {
    const nodeSchema = (JobGraphSchema as any).properties.nodes.additionalProperties;
    expect([...nodeSchema.properties.op.enum].sort()).toEqual([...GRAPH_OPERATIONS].sort());
  });
});

describe('operation normalization', () => {
  it('rewrites legacy spellings and the operation field to the canonical op', () => {
    const result = validateJobGraph(
      graph({
        src: { operation: 'import', storageKey: 'uploads/u1/a.png' },
        thumb: { operation: 'media.thumbnail', input: 'src', targetFormat: 'jpg' },
        out: { op: 'export.internal', input: 'thumb' },
      })
    );

    expect(result.errors).toEqual([]);
    expect(result.normalizedNodes?.src.op).toBe('import.upload');
    expect(result.normalizedNodes?.thumb.op).toBe('thumbnail');
    expect(result.normalizedNodes?.thumb).not.toHaveProperty('operation');
  });

  it('rejects a node without any operation instead of treating it as convert', () => {
    expect(codes(graph({ src: upload, step: { input: 'src', targetFormat: 'pdf' }, out: exportOf('step') }))).toEqual(['MISSING_OPERATION']);
  });

  it('rejects op and operation fields that name different operations', () => {
    expect(
      codes(graph({ src: upload, step: { op: 'convert', operation: 'ocr', input: 'src', targetFormat: 'pdf' }, out: exportOf('step') }))
    ).toEqual(['CONFLICTING_OPERATION']);
  });
});

describe('no invented output formats', () => {
  it.each(['convert', 'merge', 'archive.create', 'thumbnail'])('rejects %s without a target format', (op) => {
    let input: string | string[] = 'src';
    if (op === 'merge') {
      input = MERGE_INPUTS;
    } else if (op === 'archive.create') {
      input = ['src'];
    }
    expect(codes(graph({ src: upload, src2: pdfUpload, step: { op, input }, out: exportOf('step') }))).toEqual(['MISSING_TARGET_FORMAT']);
  });

  it('rejects an OCR output format the executor does not produce', () => {
    expect(
      codes(graph({ src: upload, step: { op: 'ocr', input: 'src', options: { ocrFormat: 'txt' } }, out: exportOf('step') }))
    ).toEqual(['UNSUPPORTED_OUTPUT_FORMAT']);
  });

  it('infers the fixed OCR output format', () => {
    const result = validateJobGraph(graph({ src: upload, step: { op: 'ocr', input: 'src' }, out: exportOf('step') }));
    expect(result.errors).toEqual([]);
    expect(result.inferredOutputFormats?.step).toBe('pdf');
  });
});

describe('source format checks fail closed', () => {
  it('rejects a conversion whose uploaded source format cannot be determined', () => {
    expect(
      codes(graph({ src: { op: 'import.upload', storageKey: 'uploads/u1/blob' }, step: { op: 'convert', input: 'src', targetFormat: 'pdf' }, out: exportOf('step') }))
    ).toEqual(['SOURCE_FORMAT_UNKNOWN']);
  });

  it('rejects a conversion from a format the registry does not know', () => {
    expect(
      codes(graph({ src: { op: 'import.upload', storageKey: 'uploads/u1/data.qqq' }, step: { op: 'convert', input: 'src', targetFormat: 'pdf' }, out: exportOf('step') }))
    ).toEqual(['UNKNOWN_SOURCE_FORMAT']);
  });

  it('accepts a known upload format with a supported target', () => {
    const result = validateJobGraph(graph({ src: upload, step: { op: 'convert', input: 'src', targetFormat: 'pdf' }, out: exportOf('step') }));
    expect(result.errors).toEqual([]);
    expect(result.inferredOutputFormats).toMatchObject({ src: 'docx', step: 'pdf', out: 'pdf' });
  });

  it('leaves URL imports without an extension to the runtime check', () => {
    const result = validateJobGraph(
      graph({ src: { op: 'import.url', url: 'https://files.example.org/download' }, step: { op: 'convert', input: 'src', targetFormat: 'pdf' }, out: exportOf('step') })
    );
    expect(result.errors).toEqual([]);
    expect(result.inferredOutputFormats?.src).toBe('dynamic');
  });

  it.each([
    'https://example.com/',
    'https://example.com',
    'https://example.ai/',
    'https://example.md?q=1',
    'https://example.ps/#frag',
    'https://example.au',
    'HTTP://EXAMPLE.COM/',
    'https://example.com/v1.0/',
  ])('treats root and directory URL %s as dynamic format instead of misclassifying its TLD or directory dot', (url) => {
    const result = validateJobGraph(
      graph({
        src: { op: 'import.url', url },
        step: { op: 'convert', input: 'src', targetFormat: 'pdf' },
        out: exportOf('step'),
      })
    );
    expect(result.valid, url).toBe(true);
    expect(result.errors, url).toEqual([]);
    expect(result.inferredOutputFormats?.src, url).toBe('dynamic');
  });

  it('extracts file extensions from URL pathnames while ignoring query strings, fragments, and preserving plain filename extensions', () => {
    const fromUrl = validateJobGraph(
      graph({
        src: { op: 'import.url', url: 'https://example.com/dir/report.pdf?token=1#p=2' },
        step: { op: 'convert', input: 'src', targetFormat: 'docx' },
        out: exportOf('step'),
      })
    );
    expect(fromUrl.valid).toBe(true);
    expect(fromUrl.inferredOutputFormats?.src).toBe('pdf');

    const fromStorageKey = validateJobGraph(
      graph({
        src: { op: 'import.upload', storageKey: 'uploads/u1/archive.tar.gz' },
        step: { op: 'convert', input: 'src', targetFormat: 'zip' },
        out: exportOf('step'),
      })
    );
    expect(fromStorageKey.valid).toBe(true);
    expect(fromStorageKey.inferredOutputFormats?.src).toBe('tar.gz');

    const fromCompoundUrl = validateJobGraph(
      graph({
        src: { op: 'import.url', url: 'https://example.com/releases/bundle.tar.bz2?download=1' },
        step: { op: 'convert', input: 'src', targetFormat: 'zip' },
        out: exportOf('step'),
      })
    );
    expect(fromCompoundUrl.valid).toBe(true);
    expect(fromCompoundUrl.inferredOutputFormats?.src).toBe('tar.bz2');

    const fromBase64Name = validateJobGraph(
      graph({
        src: { op: 'import.base64', file: 'SGVsbG8=', filename: 'notes.md' },
        step: { op: 'convert', input: 'src', targetFormat: 'pdf' },
        out: exportOf('step'),
      })
    );
    expect(fromBase64Name.valid).toBe(true);
    expect(fromBase64Name.inferredOutputFormats?.src).toBe('md');
  });
});

describe('legacy task translation', () => {
  it('rejects a merge task without a target format instead of merging into PDF', () => {
    expect(() =>
      linearTasksToJobGraph({ storageKey: 'uploads/u1/a.pdf' }, [{ name: 'join', operation: 'merge' } as any])
    ).toThrow(JobGraphValidationError);
  });
});

describe('restricted output formats', () => {
  it.each([
    ['thumbnail', 'src', 'gif'],
    ['merge', MERGE_INPUTS, 'docx'],
    ['archive.create', ['src'], 'tar.zst'],
  ])('rejects %s producing a format it cannot write', (op, input, targetFormat) => {
    expect(codes(graph({ src: upload, src2: pdfUpload, step: { op, input, targetFormat }, out: exportOf('step') }))).toEqual([
      'UNSUPPORTED_OUTPUT_FORMAT',
    ]);
  });

  it('rejects merging inputs that cannot be converted into the merged format', () => {
    const audioUpload = { op: 'import.upload', storageKey: 'uploads/u1/clip.mp3' };
    expect(
      codes(graph({ src: audioUpload, src2: pdfUpload, step: { op: 'merge', input: MERGE_INPUTS, targetFormat: 'pdf' }, out: exportOf('step') }))
    ).toEqual(['INCOMPATIBLE_MERGE_INPUT']);
  });

  it('accepts merging heterogeneous inputs convertible to pdf', () => {
    expect(
      codes(graph({ src: upload, src2: pdfUpload, step: { op: 'merge', input: MERGE_INPUTS, targetFormat: 'pdf' }, out: exportOf('step') }))
    ).toEqual([]);
  });

  it('reports a merge input whose uploaded format cannot be determined as unknown, not incompatible', () => {
    expect(
      codes(
        graph({
          src: { op: 'import.upload', storageKey: 'uploads/u1/blob' },
          src2: pdfUpload,
          step: { op: 'merge', input: MERGE_INPUTS, targetFormat: 'pdf' },
          out: exportOf('step'),
        })
      )
    ).toEqual(['SOURCE_FORMAT_UNKNOWN']);
  });

  it('accepts merging converted PDFs', () => {
    const result = validateJobGraph(
      graph({
        src: upload,
        src2: pdfUpload,
        pdf: { op: 'convert', input: 'src', targetFormat: 'pdf' },
        step: { op: 'merge', input: ['pdf', 'src2'], targetFormat: 'pdf' },
        out: exportOf('step'),
      })
    );
    expect(result.errors).toEqual([]);
  });
});

describe('executor conformance', () => {
  function nodeJob(graphNode: Record<string, unknown>): Job<ConversionJobData, ConversionJobResult> {
    return {
      id: 'g_conf:n1',
      data: {
        jobId: 'g_conf:n1',
        sourceFormat: 'bin',
        targetFormat: 'bin',
        fileSize: 0,
        options: {},
        graphId: 'g_conf',
        graphNodeId: 'n1',
        graphNode,
        inputArtifacts: [],
      },
      opts: { attempts: 1 },
      attemptsMade: 1,
      signal: new AbortController().signal,
      log: async () => {},
      updateProgress: async () => {},
    } as unknown as Job<ConversionJobData, ConversionJobResult>;
  }

  it.each([...GRAPH_OPERATIONS])('dispatches canonical operation %s to a handler', async (op) => {
    const outcome = await processGraphNodeJob(nodeJob({ op, input: 'missing' })).then(
      () => 'completed',
      (err: Error) => err.message
    );
    expect(outcome).not.toMatch(/Unsupported graph node operation/);
  });

  it('refuses a legacy spelling that bypassed validation', async () => {
    await expect(processGraphNodeJob(nodeJob({ op: 'archive/create', input: ['missing'] }))).rejects.toThrow(
      /Unsupported graph node operation: archive\/create/
    );
  });
});

describe('public API and graph contract guidance (pdfa, image OCR txt, PDF-only watermark)', () => {
  it('explains options.pdfStandard when targetFormat is pdfa on a PDF-capable source', () => {
    expect(unsupportedPairGuidance(FORMAT_REGISTRY.pdf, 'pdfa')).toContain('options.pdfStandard');
    expect(unsupportedPairGuidance(FORMAT_REGISTRY.png, 'pdfa')).toContain('targetFormat to "pdf"');
    const result = validateJobGraph(
      graph({
        src: { op: 'import.upload', storageKey: 'uploads/u1/doc.pdf' },
        conv: { op: 'convert', input: 'src', targetFormat: 'pdfa' },
        out: exportOf('conv'),
      })
    );
    expect(result.valid).toBe(false);
    expect(result.errors[0]?.message).toContain('options.pdfStandard');
  });

  it('explains OCR workflow when an image targets txt and keeps non-PDF watermark refused', () => {
    expect(unsupportedPairGuidance(FORMAT_REGISTRY.png, 'txt')).toContain('ocrEnabled: true');
    const imgTxt = validateJobGraph(
      graph({
        src: { op: 'import.upload', storageKey: 'uploads/u1/scan.png' },
        conv: { op: 'convert', input: 'src', targetFormat: 'txt' },
        out: exportOf('conv'),
      })
    );
    expect(imgTxt.valid).toBe(false);
    expect(imgTxt.errors[0]?.message).toContain('ocrEnabled: true');

    const pdfOnlyWatermarkOnImg = validateJobGraph(
      graph({
        src: { op: 'import.upload', storageKey: 'uploads/u1/scan.png' },
        wm: { op: 'pdf.watermark', input: 'src', options: { watermark: { type: 'text', text: 'DRAFT' } } },
        out: exportOf('wm'),
      })
    );
    expect(pdfOnlyWatermarkOnImg.valid).toBe(false);

    const unsupportedWatermark = validateJobGraph(
      graph({
        src: { op: 'import.upload', storageKey: 'uploads/u1/notes.txt' },
        wm: { op: 'watermark', input: 'src', options: { watermark: { type: 'text', text: 'DRAFT' } } },
        out: exportOf('wm'),
      })
    );
    expect(unsupportedWatermark.valid).toBe(false);
  });

  it('accepts task-driven video convert nodes (subtitles extract, thumbnail, packaging) only when the task option is set', () => {
    const validExtract = validateJobGraph(
      graph({
        src: { op: 'import.upload', storageKey: 'uploads/u1/clip.mkv' },
        conv: { op: 'convert', input: 'src', targetFormat: 'srt', options: { subtitles: { mode: 'extract' } } },
        out: exportOf('conv'),
      })
    );
    expect(validExtract.valid).toBe(true);

    const validThumb = validateJobGraph(
      graph({
        src: { op: 'import.upload', storageKey: 'uploads/u1/clip.mkv' },
        conv: { op: 'convert', input: 'src', targetFormat: 'png', options: { thumbnail: { at: ['00:00:00.500'] } } },
        out: exportOf('conv'),
      })
    );
    expect(validThumb.valid).toBe(true);

    const validHls = validateJobGraph(
      graph({
        src: { op: 'import.upload', storageKey: 'uploads/u1/clip.mkv' },
        conv: { op: 'convert', input: 'src', targetFormat: 'hls', options: { packaging: { format: 'hls' } } },
        out: exportOf('conv'),
      })
    );
    expect(validHls.valid).toBe(true);

    const missingOpt = validateJobGraph(
      graph({
        src: { op: 'import.upload', storageKey: 'uploads/u1/clip.mkv' },
        conv: { op: 'convert', input: 'src', targetFormat: 'srt' },
        out: exportOf('conv'),
      })
    );
    expect(missingOpt.valid).toBe(false);
  });
});
