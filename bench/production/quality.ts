/**
 * Quality score of one output where the target family has a metric the quality benchmark already uses:
 *   ssim              raster picture (>= 8x8) to raster picture; ffmpeg's whole-image SSIM of the output against the source (bench/measure.ts)
 *   pixel-similarity  micro raster picture (< 8x8, where SSIM cannot form a window): 1 - MAE/255 over raw RGBA pixels
 *   word-f1           a document, sheet or slide deck to PDF, text, CSV or HTML (and a PDF to text): word F1 of the output text against the
 *                     source text, read by readers that are not the converter (bench/text-metrics.ts, bench/office-words.ts, `pdftotext`)
 *   duration-ratio    audio or video to audio or video: shorter over longer duration as `ffprobe` reads them
 * A pair with none of these, or whose source a reader cannot open, has no score (null); a missing score is never a failure.
 */
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { plainText, sourceText } from '../office-words';
import { runTool } from '../tools';
import { wordF1 } from '../text-metrics';
import { measureSsimPsnr, probeFile } from '../../tests/helpers/ffmpeg-measure';
import type { ProbeTools } from './validate';
import type { Quality } from './types';

const RASTER_SOURCES: ReadonlySet<string> = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'tiff', 'tif']);
const RASTER_TARGETS: ReadonlySet<string> = new Set([...RASTER_SOURCES, 'avif']);
const TIFF_FORMATS: ReadonlySet<string> = new Set(['tiff', 'tif']);
/** Formats libvips (sharp) cannot decode directly; independent tools convert them to PNG before raw RGBA comparison. */
const SHARP_UNSUPPORTED_RASTERS: ReadonlySet<string> = new Set(['bmp']);
/** Minimum edge length in pixels for FFmpeg SSIM; smaller pictures cannot form an 8x8 window and emit false 0.0000 or NaN. */
const SSIM_MIN_EDGE_PX = 8;
const MAX_CHANNEL_VALUE = 255;
const RGBA_CHANNELS = 4;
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

/** Converts a raster format that sharp cannot decode directly to PNG via an independent CLI reader. */
function decodeMicroImagePng(format: string, file: string, tools: ProbeTools, pngPath: string): string | null {
  if (!SHARP_UNSUPPORTED_RASTERS.has(format)) return file;
  if (tools.magick !== '') {
    runTool(tools.magick, [`${format}:${file}[0]`, '-auto-orient', '-colorspace', 'sRGB', pngPath]);
    return pngPath;
  }
  if (tools.ffmpeg !== '') {
    runTool(tools.ffmpeg, ['-hide_banner', '-nostdin', '-v', 'error', '-y', '-i', file, '-frames:v', '1', pngPath]);
    return pngPath;
  }
  return null;
}

/** Reads an image as exact 8-bit sRGB RGBA pixels at the reference geometry. */
async function readRgbaPixels(file: string, width: number, height: number): Promise<Buffer> {
  return sharp(file)
    .resize(width, height, { fit: 'fill', kernel: 'nearest' })
    .toColourspace('srgb')
    .ensureAlpha()
    .raw()
    .toBuffer();
}

/**
 * Exact pixel similarity (`1 - MAE/255`) over raw RGBA pixels for images smaller than 8x8 where FFmpeg SSIM cannot form
 * a valid window. Returns 1.0 for pixel-identical outputs and lower values as channel differences grow.
 */
async function scoreMicroRaster(
  facts: QualityFacts,
  tools: ProbeTools,
  decoded: { source: string; output: string; width: number; height: number },
  workDir: string
): Promise<Quality | null> {
  const sourcePath = decodeMicroImagePng(facts.source, decoded.source, tools, path.join(workDir, 'quality-micro-source.png'));
  const outputPath = decodeMicroImagePng(facts.target, decoded.output, tools, path.join(workDir, 'quality-micro-output.png'));
  if (sourcePath === null || outputPath === null) return null;
  const [sourceRaw, outputRaw] = await Promise.all([
    readRgbaPixels(sourcePath, decoded.width, decoded.height),
    readRgbaPixels(outputPath, decoded.width, decoded.height),
  ]);
  const expectedBytes = decoded.width * decoded.height * RGBA_CHANNELS;
  if (expectedBytes === 0 || sourceRaw.length !== expectedBytes || outputRaw.length !== expectedBytes) return null;
  let absDiffSum = 0;
  for (let i = 0; i < expectedBytes; i++) {
    absDiffSum += Math.abs(sourceRaw[i] - outputRaw[i]);
  }
  const mae = absDiffSum / expectedBytes;
  return { metric: 'pixel-similarity', value: 1 - mae / MAX_CHANNEL_VALUE };
}

async function scoreRaster(facts: QualityFacts, tools: ProbeTools, files: { source: string; output: string }, workDir: string): Promise<Quality | null> {
  if (tools.ffmpeg === '' || tools.ffprobe === '') return null;
  const source = rasterInputForSsim(facts.source, files.source, tools.magick, path.join(workDir, 'quality-source-decoded.png'));
  const output = rasterInputForSsim(facts.target, files.output, tools.magick, path.join(workDir, 'quality-output-decoded.png'));
  if (source === null || output === null) return null;
  const reference = probeFile(tools.ffprobe, source).streams[0];
  if (reference?.width === undefined || reference.height === undefined) return null;
  if (reference.width < SSIM_MIN_EDGE_PX || reference.height < SSIM_MIN_EDGE_PX) {
    return scoreMicroRaster(facts, tools, { source, output, width: reference.width, height: reference.height }, workDir);
  }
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
    if (RASTER_SOURCES.has(facts.source) && RASTER_TARGETS.has(facts.target)) return await scoreRaster(facts, tools, files, workDir);
    if (MEDIA_CATEGORIES.has(facts.sourceCategory) && MEDIA_CATEGORIES.has(facts.targetCategory)) return scoreDuration(tools, files);
    return await scoreText(facts, tools, files);
  } catch {
    return null;
  }
}
