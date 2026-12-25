/**
 * Leaf registry format-definition types shared across format tables and standalone packages
 * without pulling in job-graph, queue, or web-framework dependencies.
 */

export type FormatCategory =
  | 'image'
  | 'document'
  | 'data'
  | 'spreadsheet'
  | 'presentation'
  | 'archive'
  | 'audio'
  | 'video'
  | 'subtitle'
  | 'ebook'
  | 'font'
  | 'cad'
  | 'vector';

export interface FormatOptionsSchema {
  quality?: boolean;
  fit?: boolean;
  stripMetadata?: boolean;
  background?: boolean;
  dpi?: boolean;
  imageDpi?: boolean;
  jpegQuality?: boolean;
  layout?: boolean;
  orientation?: boolean;
  delimiter?: boolean;
  hasHeaders?: boolean;
  sheetIndex?: boolean;
  compressionLevel?: boolean;
  archiveCoder?: boolean;
  splitVolumeBytes?: boolean;
  zstdDict?: boolean;
  solid?: boolean;
  // Media options
  audioBitrate?: boolean;
  audioChannels?: boolean;
  audioSampleRate?: boolean;
  audioVolume?: boolean;
  videoResolution?: boolean;
  videoFps?: boolean;
  videoCodec?: boolean;
  duration?: boolean;
  // Document & Office options
  pages?: boolean;
  password?: boolean;
  preserveTables?: boolean;
  ocrEnabled?: boolean;
  ocrLanguage?: boolean;
  ocrMode?: boolean;
  ocrDetectOrientation?: boolean;
  ocrDeskew?: boolean;
  ocrDensityThreshold?: boolean;
  ocrEngineMarkup?: boolean;
  margin?: boolean;
  // Color quantization options
  colorDepth?: boolean;
  colors?: boolean;
  palette?: boolean;
  dither?: boolean;
  allowEmbeddedPreview?: boolean;
  // RAW & HDR pipeline options
  outputDepth?: boolean;
  gainMap?: boolean;
  demosaicMethod?: boolean;
  targetColorSpace?: boolean;
  highlightReconstruction?: boolean;
}

export type ResourceClass = 'light' | 'cpu' | 'memory' | 'gpu';

export interface FormatDefinition {
  id: string;
  name: string;
  extension: string;
  mimeType: string;
  category: FormatCategory;
  description: string;
  targetFormats: string[];
  optionsSchema?: FormatOptionsSchema;
  available?: boolean;
  resourceClass?: ResourceClass;
}
