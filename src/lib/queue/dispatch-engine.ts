import { dispatchConversion } from '../conversions/dispatch';
import type { ConversionEnginePort, EngineResult } from './engine-port';

/**
 * Conversion engine adapter backed by the shared dispatcher: native engines when the pair has a
 * native route and the engine is installed, otherwise the in-process engine. Used by the queue
 * workers and as the graph executor's default engine.
 */
export const dispatchEngine: ConversionEnginePort = {
  name: 'dispatch-engine',
  async convert(input, sourceFormat, targetFormat, options, originalFilename): Promise<EngineResult> {
    const res = await dispatchConversion(input, sourceFormat, targetFormat, options, originalFilename);
    const out: Omit<EngineResult, 'buffer'> = {
      size: res.size,
      mimeType: res.mimeType,
      filename: res.filename,
      engineUsed: res.engineUsed,
      engine: res.engine,
      engineVersion: res.engineVersion,
      executionTimeMs: res.executionTimeMs,
      filePath: res.filePath,
      metadata: res.metadata,
      fallbackReason: res.fallbackReason,
      fallbackChain: res.fallbackChain,
      skippedLinks: res.skippedLinks,
      ocrExtractedText: res.ocrExtractedText,
      ocrEngine: res.ocrEngine,
      ocrConfidence: res.ocrConfidence,
      sourceFrameCount: res.sourceFrameCount,
      frameUsed: res.frameUsed,
    };
    // Preserve lazy `buffer` property descriptors so disk-backed outputs are not eagerly loaded into RAM.
    const bufferDescriptor = Object.getOwnPropertyDescriptor(res, 'buffer');
    if (bufferDescriptor) {
      Object.defineProperty(out, 'buffer', bufferDescriptor);
    } else {
      Object.defineProperty(out, 'buffer', {
        value: res.buffer,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    return out as EngineResult;
  },
};
