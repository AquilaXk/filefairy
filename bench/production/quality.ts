/**
 * Quality score of one output where the target family has a metric the quality benchmark already uses:
 *   ssim            raster picture to raster picture; ffmpeg's whole-image SSIM of the output against the source (bench/measure.ts)
 *   word-f1         a document, sheet or slide deck to PDF, text, CSV or HTML (and a PDF to text): word F1 of the output text against the
 *                   source text, read by readers that are not the converter (bench/text-metrics.ts, bench/office-words.ts, `pdftotext`)
 *   duration-ratio  audio or video to audio or video: shorter over longer duration as `ffprobe` reads them
 * A pair with none of these, or whose source a reader cannot open, has no score (null); a missing score is never a failure.
 */
import fs from 'node:fs';
import path from 'node:path';
import { plainText, sourceText } from '../office-words';
import { runTool } from '../tools';
import { wordF1 } from '../text-metrics';
import { measureSsimPsnr, probeFile } from '../../tests/helpers/ffmpeg-measure';
import type { ProbeTools } from './validate';
import type { Quality } from './types';

const RASTER_SOURCES: ReadonlySet<string> = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'tiff', 'tif']);
const RASTER_TARGETS: ReadonlySet<string> = new Set([...RASTER_SOURCES, 'avif']);
const TIFF_FORMATS: ReadonlySet<string> = new Set(['tiff', 'tif']);
const TEXT_TARGETS: ReadonlySet<string> = new Set(['pdf', 'txt', 'csv', 'html', 'md']);
const DOCUMENT_CATEGORIES: ReadonlySet<string> = new Set(['document', 'spreadsheet', 'presentation', 'ebook']);
const MEDIA_CATEGORIES: ReadonlySet<string> = new Set(['audio', 'video']);
const PLAIN_TEXT: ReadonlySet<string> = new Set(['txt', 'csv', 'md']);

export interface QualityFacts {
  source: string;
  target: string;
  sourceCategory: string;
  targetCategory: string;
  sourceBytes: Buffer;
  outputBytes: Buffer;
  /** The output is a ZIP of pages: not scored. */
  archive: boolean;
}

const noReader = { server: (): never => { throw new Error('no reader of the 97-2003 formats'); } };

function textOf(format: string, file: string, tools: ProbeTools): Promise<string> {
  if (format === 'pdf') return Promise.resolve(runTool(tools.pdftotext, ['-q', file, '-']).stdout.toString('utf8'));
  if (PLAIN_TEXT.has(format)) return Promise.resolve(plainText(fs.readFileSync(file)));
  return sourceText(format, file, noReader);
}

async function scoreText(facts: QualityFacts, tools: ProbeTools, files: { source: string; output: string }): Promise<Quality | null> {
  if (tools.pdftotext === '' || !TEXT_TARGETS.has(facts.target)) return null;
  const sourceIsText = DOCUMENT_CATEGORIES.has(facts.sourceCategory) || facts.source === 'pdf' || facts.source === 'html' || facts.source === 'md';
  if (!sourceIsText) return null;
  const reference = await textOf(facts.source, files.source, tools);
  const hypothesis = await textOf(facts.target, files.output, tools);
  return { metric: 'word-f1', value: wordF1(reference, hypothesis) };
}

/**
 * Decodes a TIFF file to PNG through ImageMagick before FFmpeg computes SSIM. FFmpeg's built-in TIFF
 * decoder misdecodes old-style JPEG (compression tag 6) and JPEG-compressed (compression tag 7) TIFFs
 * and emits a false ~0.0000 score.
 */
function rasterInputForSsim(format: string, file: string, magick: string, pngPath: string): string | null {
  if (!TIFF_FORMATS.has(format)) return file;
  if (magick === '') return null;
  runTool(magick, [`tiff:${file}[0]`, '-auto-orient', '-colorspace', 'sRGB', pngPath]);
  return pngPath;
}

function scoreRaster(facts: QualityFacts, tools: ProbeTools, files: { source: string; output: string }, workDir: string): Quality | null {
  if (tools.ffmpeg === '' || tools.ffprobe === '') return null;
  const source = rasterInputForSsim(facts.source, files.source, tools.magick, path.join(workDir, 'quality-source-decoded.png'));
  const output = rasterInputForSsim(facts.target, files.output, tools.magick, path.join(workDir, 'quality-output-decoded.png'));
  if (source === null || output === null) return null;
  const reference = probeFile(tools.ffprobe, source).streams[0];
  if (reference?.width === undefined || reference.height === undefined) return null;
  const { ssim } = measureSsimPsnr(tools.ffmpeg, output, source, { width: reference.width, height: reference.height });
  return { metric: 'ssim', value: ssim };
}

function scoreDuration(tools: ProbeTools, files: { source: string; output: string }): Quality | null {
  if (tools.ffprobe === '') return null;
  const seconds = (file: string): number => Number(probeFile(tools.ffprobe, file).format.duration ?? Number.NaN);
  const [before, after] = [seconds(files.source), seconds(files.output)];
  if (!(before > 0) || !(after > 0)) return null;
  return { metric: 'duration-ratio', value: Math.min(before, after) / Math.max(before, after) };
}

/** The score of an output, or null when the pair has no metric or a reader could not open one side. */
export async function scoreOutput(facts: QualityFacts, tools: ProbeTools, workDir: string): Promise<Quality | null> {
  if (facts.archive) return null;
  const files = { source: path.join(workDir, `quality-source.${facts.source}`), output: path.join(workDir, `quality-output.${facts.target}`) };
  fs.writeFileSync(files.source, facts.sourceBytes);
  fs.writeFileSync(files.output, facts.outputBytes);
  try {
    if (RASTER_SOURCES.has(facts.source) && RASTER_TARGETS.has(facts.target)) return scoreRaster(facts, tools, files, workDir);
    if (MEDIA_CATEGORIES.has(facts.sourceCategory) && MEDIA_CATEGORIES.has(facts.targetCategory)) return scoreDuration(tools, files);
    return await scoreText(facts, tools, files);
  } catch {
    return null;
  }
}
