/**
 * Lightweight edge entry barrel.
 * Import worker/pipeline modules directly from their subpaths (`./workers/*`, `./pipelines/*`, `./opfs/*`)
 * so browser/server chunks do not pull the full worker graph transitively.
 */
export * from './pure';
export {
  type ConversionTier,
  type EdgeCapabilities,
  type TierResolution,
  type WebGpuCapabilities,
  type MicroVMOffloadEvaluation,
  EDGE_VIDEO_SOURCE_FORMATS,
  EDGE_VIDEO_TARGET_FORMATS,
  EDGE_AUDIO_SOURCE_FORMATS,
  SUPPORTED_OPFS_STREAMING_CONVERSIONS,
  MICROVM_PAYLOAD_BUDGETS,
  checkWasmSimdSupport,
  checkOpfsSupport,
  checkWebCodecsSupport,
  checkWebGpuSupport,
  probeWebGpuCapabilities,
  probeEdgeCapabilities,
  isOpfsStreamingSupported,
  parsePageRangeCount,
  evaluateMicroVMOffload,
  shouldOffloadToMicroVM,
  resolveConversionTier,
  resolveTierAfterEdgeFailure,
} from './tier-router';
