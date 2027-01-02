import sharp from 'sharp';
import { ConversionFailedError, UnsupportedOptionError } from '../types';
import type { ConversionOptions, PdfOptimizeProfile } from '../types';
import { OPTIMIZABLE_FORMATS, optimizeUnavailableMessage } from '../jobs/optimize-formats';
import { compressPdf, DEFAULT_PDF_OPTIMIZE_PROFILE, PDF_OPTIMIZE_PROFILES } from './pdf-postprocess/compress';
import { assertEncodedImageWithinLimit } from './image-input-limits';
import { optimisePng } from './png-optimise';
import { optimizeSvgBuffer } from './svg-optimise';

/** What the job lets one optimiser run use: its abort signal, and the time left to the job deadline. */
export interface OptimizerRun {
  /** Fires at the job deadline, on cancel and on takeover; an optimiser stops its work, and any child process, when it does. */
  signal: AbortSignal;
  /** Milliseconds left until the job deadline; undefined when the job has none. Every stage is held to it. */
  remainingMs?: number;
}

export type OptimizerFunction = (
  buffer: Buffer,
  options: ConversionOptions,
  run: OptimizerRun
) => Promise<{ buffer: Buffer; optimized: boolean; modified?: boolean }>;

export type OptimizerRegistry = ReadonlyMap<string, OptimizerFunction>;

const JPEG_QUALITY_BY_PROFILE: Readonly<Record<PdfOptimizeProfile, number>> = {
  archive: 92,
  print: 88,
  web: 80,
  max: 65,
};

const WEBP_QUALITY_BY_PROFILE: Readonly<Record<PdfOptimizeProfile, number>> = {
  archive: 92,
  print: 88,
  web: 80,
  max: 65,
};

const AVIF_QUALITY_BY_PROFILE: Readonly<Record<PdfOptimizeProfile, number>> = {
  archive: 80,
  print: 70,
  web: 60,
  max: 45,
};

const GIF_SETTINGS_BY_PROFILE: Readonly<Record<PdfOptimizeProfile, { colours: number; dither: number }>> = {
  archive: { colours: 256, dither: 1.0 },
  print: { colours: 256, dither: 0.8 },
  web: { colours: 128, dither: 0.7 },
  max: { colours: 64, dither: 0.5 },
};

const PNG_PALETTE_QUALITY_BY_PROFILE: Readonly<Partial<Record<PdfOptimizeProfile, number>>> = {
  web: 85,
  max: 70,
};

function resolveImageProfile(options: ConversionOptions): PdfOptimizeProfile {
  const profile = options.optimize?.profile ?? DEFAULT_PDF_OPTIMIZE_PROFILE;
  if (!PDF_OPTIMIZE_PROFILES.includes(profile)) {
    throw new UnsupportedOptionError(
      `The optimize profile must be one of ${PDF_OPTIMIZE_PROFILES.join(', ')}; got ${JSON.stringify(profile)}.`
    );
  }
  return profile;
}

function resolveOptionalQuality(options: ConversionOptions): number | undefined {
  if (options.quality === undefined) return undefined;
  if (typeof options.quality !== 'number' || !Number.isInteger(options.quality) || options.quality < 1 || options.quality > 100) {
    throw new UnsupportedOptionError('Option "quality" must be an integer between 1 and 100.');
  }
  return options.quality;
}

/** PDF: the profile of `options.optimize`, with the password and rights confirmation the node carries for an encrypted input. */
const optimizePdf: OptimizerFunction = (buffer, options, run) =>
  compressPdf(
    buffer,
    options.optimize,
    { password: options.password, confirmEditRights: options.confirmEditRights },
    { signal: run.signal, remainingMs: run.remainingMs }
  );

/**
 * PNG: lossless oxipng + libvips zlib level-9 recompression for `archive`/`print`, plus optional palette quantization
 * for `web`/`max`. Never returns a file larger than the input.
 */
const optimizePng: OptimizerFunction = async (buffer, options, run) => {
  run.signal.throwIfAborted();
  const profile = resolveImageProfile(options);
  const explicitQuality = resolveOptionalQuality(options);
  await assertEncodedImageWithinLimit(buffer);
  run.signal.throwIfAborted();

  let best = await optimisePng(buffer, { signal: run.signal });
  run.signal.throwIfAborted();

  try {
    const losslessCandidate = await sharp(buffer, { failOn: 'error' })
      .keepIccProfile()
      .png({ compressionLevel: 9, effort: 9, adaptiveFiltering: true, palette: false })
      .toBuffer();
    const losslessOptimised = await optimisePng(losslessCandidate, { signal: run.signal });
    if (losslessOptimised.length < best.length) best = losslessOptimised;

    const paletteQuality = explicitQuality ?? PNG_PALETTE_QUALITY_BY_PROFILE[profile];
    if (paletteQuality !== undefined) {
      run.signal.throwIfAborted();
      const paletteCandidate = await sharp(buffer, { failOn: 'error' })
        .keepIccProfile()
        .png({ palette: true, quality: paletteQuality, compressionLevel: 9, effort: 8 })
        .toBuffer();
      const paletteOptimised = await optimisePng(paletteCandidate, { signal: run.signal });
      if (paletteOptimised.length < best.length) best = paletteOptimised;
    }
  } catch (err) {
    if (run.signal.aborted) throw run.signal.reason ?? err;
    throw new ConversionFailedError(`PNG optimization failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  return best.length < buffer.length ? { buffer: best, optimized: true } : { buffer, optimized: false };
};

/**
 * JPEG: progressive mozjpeg optimization via sharp/libvips with profile-selected quality (or explicit `options.quality`),
 * preserving ICC profiles and applying EXIF orientation before stripping redundant metadata. Never grows the input.
 */
const optimizeJpeg: OptimizerFunction = async (buffer, options, run) => {
  run.signal.throwIfAborted();
  const profile = resolveImageProfile(options);
  const quality = resolveOptionalQuality(options) ?? JPEG_QUALITY_BY_PROFILE[profile];
  await assertEncodedImageWithinLimit(buffer);
  run.signal.throwIfAborted();

  try {
    let pipeline = sharp(buffer, { failOn: 'error' }).keepIccProfile();
    if (profile === 'archive') {
      pipeline = pipeline.keepExif();
    } else {
      pipeline = pipeline.rotate();
    }
    const candidate = await pipeline
      .jpeg({
        quality,
        mozjpeg: true,
        progressive: true,
        optimiseCoding: true,
        optimiseScans: true,
        trellisQuantisation: true,
        overshootDeringing: true,
      })
      .toBuffer();
    return candidate.length > 0 && candidate.length < buffer.length
      ? { buffer: candidate, optimized: true }
      : { buffer, optimized: false };
  } catch (err) {
    if (run.signal.aborted) throw run.signal.reason ?? err;
    throw new ConversionFailedError(`JPEG optimization failed: ${err instanceof Error ? err.message : String(err)}`);
  }
};

/**
 * WebP: sharp WebP optimization (`effort: 6`) with profile-selected quality (or explicit `options.quality`),
 * preserving ICC profiles and animation frames (`animated: true`). Never grows the input.
 */
const optimizeWebp: OptimizerFunction = async (buffer, options, run) => {
  run.signal.throwIfAborted();
  const profile = resolveImageProfile(options);
  const quality = resolveOptionalQuality(options) ?? WEBP_QUALITY_BY_PROFILE[profile];
  await assertEncodedImageWithinLimit(buffer);
  run.signal.throwIfAborted();

  try {
    let pipeline = sharp(buffer, { failOn: 'error', animated: true }).keepIccProfile();
    if (profile === 'archive') {
      pipeline = pipeline.keepExif();
    } else {
      pipeline = pipeline.rotate();
    }
    const candidate = await pipeline
      .webp({ quality, effort: 6, smartSubsample: true })
      .toBuffer();
    return candidate.length > 0 && candidate.length < buffer.length
      ? { buffer: candidate, optimized: true }
      : { buffer, optimized: false };
  } catch (err) {
    if (run.signal.aborted) throw run.signal.reason ?? err;
    throw new ConversionFailedError(`WebP optimization failed: ${err instanceof Error ? err.message : String(err)}`);
  }
};

/**
 * AVIF: sharp AVIF optimization with profile-selected quality (or explicit `options.quality`),
 * preserving ICC profiles. Never grows the input.
 */
const optimizeAvif: OptimizerFunction = async (buffer, options, run) => {
  run.signal.throwIfAborted();
  const profile = resolveImageProfile(options);
  const quality = resolveOptionalQuality(options) ?? AVIF_QUALITY_BY_PROFILE[profile];
  await assertEncodedImageWithinLimit(buffer);
  run.signal.throwIfAborted();

  try {
    let pipeline = sharp(buffer, { failOn: 'error' }).keepIccProfile();
    if (profile === 'archive') {
      pipeline = pipeline.keepExif();
    } else {
      pipeline = pipeline.rotate();
    }
    const candidate = await pipeline
      .avif({ quality, effort: 5 })
      .toBuffer();
    return candidate.length > 0 && candidate.length < buffer.length
      ? { buffer: candidate, optimized: true }
      : { buffer, optimized: false };
  } catch (err) {
    if (run.signal.aborted) throw run.signal.reason ?? err;
    throw new ConversionFailedError(`AVIF optimization failed: ${err instanceof Error ? err.message : String(err)}`);
  }
};

/**
 * GIF: animated or still GIF recompression via sharp/libvips (`effort: 10`) with profile-selected
 * palette colours and dithering. Never grows the input.
 */
const optimizeGif: OptimizerFunction = async (buffer, options, run) => {
  run.signal.throwIfAborted();
  const profile = resolveImageProfile(options);
  const explicitQuality = resolveOptionalQuality(options);
  const preset = GIF_SETTINGS_BY_PROFILE[profile];
  const colours =
    explicitQuality !== undefined
      ? Math.max(16, Math.min(256, Math.round((explicitQuality / 100) * 256)))
      : preset.colours;
  await assertEncodedImageWithinLimit(buffer);
  run.signal.throwIfAborted();

  try {
    const candidate = await sharp(buffer, { failOn: 'error', animated: true })
      .gif({ effort: 10, colours, dither: preset.dither })
      .toBuffer();
    return candidate.length > 0 && candidate.length < buffer.length
      ? { buffer: candidate, optimized: true }
      : { buffer, optimized: false };
  } catch (err) {
    if (run.signal.aborted) throw run.signal.reason ?? err;
    throw new ConversionFailedError(`GIF optimization failed: ${err instanceof Error ? err.message : String(err)}`);
  }
};

/**
 * SVG: clean-room bounded lossless SVG optimizer stripping comments, metadata, editor namespaces,
 * empty `<defs/>`, redundant whitespace, and excessive float precision outside protected tags.
 */
const optimizeSvg: OptimizerFunction = async (buffer, options, run) => {
  run.signal.throwIfAborted();
  resolveImageProfile(options);
  resolveOptionalQuality(options);
  return optimizeSvgBuffer(buffer, run.signal);
};

/** The optimiser of each format in `OPTIMIZABLE_FORMATS`, which graph validation consults at submission. */
const OPTIMIZER_ENTRIES: ReadonlyArray<readonly [string, OptimizerFunction]> = [
  ['pdf', optimizePdf],
  ['png', optimizePng],
  ['jpg', optimizeJpeg],
  ['jpeg', optimizeJpeg],
  ['webp', optimizeWebp],
  ['avif', optimizeAvif],
  ['gif', optimizeGif],
  ['svg', optimizeSvg],
];

export const OPTIMIZERS: OptimizerRegistry = new Map(OPTIMIZER_ENTRIES);
export const DEFAULT_OPTIMIZERS: OptimizerRegistry = OPTIMIZERS;

export function getOptimizer(format: string, registry: OptimizerRegistry = OPTIMIZERS): OptimizerFunction {
  const normalized = (format || '').trim().replace(/^\./, '').toLowerCase();
  const optimizer = registry.get(normalized);
  if (!optimizer) {
    throw new UnsupportedOptionError(optimizeUnavailableMessage(normalized));
  }
  return optimizer;
}

export { OPTIMIZABLE_FORMATS };
