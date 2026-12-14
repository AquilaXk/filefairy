/**
 * Single source of truth for job graph node operations: the canonical names the node executor
 * runs, the legacy spellings accepted at the API and rewritten to them, and per-operation rules.
 */
import { baseCredits, minuteSurcharge } from '../billing/credits';

export const GRAPH_OPERATIONS = [
  'import.upload',
  'import.url',
  'import.base64',
  'import.raw',
  'import.s3',
  'import.gcs',
  'import.azure-blob',
  'import.sftp',
  'import.webdav',
  'import.swift',
  'convert',
  'ocr',
  'optimize',
  'thumbnail',
  'media.package',
  'watermark',
  'pdf.watermark',
  'pdf.protect',
  'pdf.unlock',
  'pdf.split-pages',
  'pdf.extract-pages',
  'pdf.delete-pages',
  'pdf.reorder-pages',
  'pdf.rotate-pages',
  'pdf.sign',
  'pdf.redact',
  'merge',
  'metadata',
  'metadata.write',
  'capture.website',
  'archive.create',
  'archive.extract',
  'export.url',
  'export.s3',
  'export.gcs',
  'export.azure-blob',
  'export.sftp',
  'export.webdav',
  'export.swift',
  'export.internal',
] as const;

export type GraphOperation = (typeof GRAPH_OPERATIONS)[number];

export const GRAPH_OPERATION_SET: ReadonlySet<string> = new Set(GRAPH_OPERATIONS);

/**
 * Legacy spellings normalized for internal callers (the legacy-task adapter and typed scheduler
 * graphs); nodes are stored and executed under the canonical name. The public API schema
 * requires the canonical `op`, so these spellings are rejected there.
 */
export const LEGACY_GRAPH_OPERATION_ALIASES: Readonly<Record<string, GraphOperation>> = {
  import: 'import.upload',
  archive: 'archive.create',
  'archive/create': 'archive.create',
  'archive/extract': 'archive.extract',
  'media.thumbnail': 'thumbnail',
};

export const IMPORT_OPERATIONS: ReadonlySet<GraphOperation> = new Set<GraphOperation>([
  'import.upload',
  'import.url',
  'import.base64',
  'import.raw',
  'import.s3',
  'import.gcs',
  'import.azure-blob',
  'import.sftp',
  'import.webdav',
  'import.swift',
]);
/** Operations that make files from nothing the graph holds: an import brings a file in, a website capture draws a page. They take no input. */
export const SOURCE_OPERATIONS: ReadonlySet<GraphOperation> = new Set<GraphOperation>([...IMPORT_OPERATIONS, 'capture.website']);
export const EXPORT_OPERATIONS: ReadonlySet<GraphOperation> = new Set<GraphOperation>([
  'export.url',
  'export.s3',
  'export.gcs',
  'export.azure-blob',
  'export.sftp',
  'export.webdav',
  'export.swift',
  'export.internal',
]);

/** Imports that read from the customer's own store, named by a saved credential or by credentials sealed with the node. */
export const STORAGE_IMPORT_OPERATIONS: ReadonlySet<string> = new Set([
  'import.s3',
  'import.gcs',
  'import.azure-blob',
  'import.sftp',
  'import.webdav',
  'import.swift',
]);
/** Exports that write to the customer's own store. */
export const STORAGE_EXPORT_OPERATIONS: ReadonlySet<string> = new Set([
  'export.s3',
  'export.gcs',
  'export.azure-blob',
  'export.sftp',
  'export.webdav',
  'export.swift',
]);

export function isGraphOperation(value: string): value is GraphOperation {
  return GRAPH_OPERATION_SET.has(value);
}

/**
 * How a node of each operation is charged (docs/policy-decisions.md, entry 15). An operation that runs once for each input
 * and makes one output of it charges `per-output`, as a batch charges each file; an optimize node charges only the outputs
 * it made smaller (`per-gained-output`). An operation that does one job over all its inputs (a merge, the metadata of its
 * first input, an archive made or unpacked) charges `once`. `free` never charges, since the node only moves files in or
 * out. A node that produced nothing charges nothing.
 */
type ChargeRule = 'per-output' | 'per-gained-output' | 'once' | 'free';

const CHARGE_RULES: Readonly<Record<GraphOperation, ChargeRule>> = {
  'import.upload': 'free',
  'import.url': 'free',
  'import.base64': 'free',
  'import.raw': 'free',
  'import.s3': 'free',
  'import.gcs': 'free',
  'import.azure-blob': 'free',
  'import.sftp': 'free',
  'import.webdav': 'free',
  'import.swift': 'free',
  convert: 'per-output',
  ocr: 'per-output',
  optimize: 'per-gained-output',
  thumbnail: 'per-output',
  'media.package': 'per-output',
  watermark: 'per-output',
  'pdf.watermark': 'per-output',
  'pdf.protect': 'per-output',
  'pdf.unlock': 'per-output',
  'pdf.split-pages': 'per-output',
  'pdf.extract-pages': 'per-output',
  'pdf.delete-pages': 'per-output',
  'pdf.reorder-pages': 'per-output',
  'pdf.rotate-pages': 'per-output',
  'pdf.sign': 'per-output',
  'pdf.redact': 'per-output',
  merge: 'once',
  metadata: 'once',
  'metadata.write': 'per-output',
  'capture.website': 'once',
  'archive.create': 'once',
  'archive.extract': 'once',
  'export.url': 'free',
  'export.s3': 'free',
  'export.gcs': 'free',
  'export.azure-blob': 'free',
  'export.sftp': 'free',
  'export.webdav': 'free',
  'export.swift': 'free',
  'export.internal': 'free',
};

function chargeRuleOf(op: string | undefined): ChargeRule {
  if (op === undefined || !isGraphOperation(op)) {
    throw new TypeError(`Graph operation "${op}" has no charge rule.`);
  }
  return CHARGE_RULES[op];
}

/** What a node produced when it ended: its outputs, and for an optimize node whether each artifact was made smaller. */
export interface GraphNodeProduct {
  outputs: number;
  optimizations: ReadonlyArray<{ optimized: boolean }>;
}

/**
 * What a node's charge is made of besides the number of outputs: the credits of the class of each input of a `convert` node, in input
 * order (a `convert` node makes one output of each input), and how long the node ran.
 */
export interface GraphNodeCredits {
  inputClassCredits: readonly number[];
  processingMs: number;
}

/**
 * The credits a node of `op` charges once it completed with `product`: a node charged per output charges one credit for each output,
 * a `convert` node the credits of the class of each of its inputs, and a `convert` node that made outputs adds one credit for every
 * started minute it ran beyond the first (docs/policy-decisions.md, entry 285).
 */
export function graphNodeCharge(op: string | undefined, product: GraphNodeProduct, credits: GraphNodeCredits = { inputClassCredits: [], processingMs: 0 }): number {
  switch (chargeRuleOf(op)) {
    case 'per-output':
      if (op !== 'convert') return product.outputs;
      return product.outputs > 0 ? credits.inputClassCredits.reduce((sum, each) => sum + each, 0) + minuteSurcharge(credits.processingMs) : 0;
    case 'per-gained-output':
      return product.optimizations.filter((o) => o.optimized).length;
    case 'once':
      return product.outputs > 0 ? 1 : 0;
    case 'free':
      return 0;
  }
}

/** The inputs a node names. */
function declaredInputCount(input: string | string[] | undefined): number {
  if (input === undefined) return 0;
  return Array.isArray(input) ? input.length : 1;
}

/**
 * The units a node of `op` that names `input` reserves when its graph is submitted, by the rule it is charged by: a node
 * charged per output one for each input it declares (the most it charges when each input holds one file), a `once` node
 * one, a `free` node none.
 */
function staticallyKnownOutputFormat(upstreamNode: Record<string, unknown> | undefined): string | undefined {
  if (!upstreamNode) return undefined;
  const op = typeof upstreamNode.op === 'string' ? upstreamNode.op : undefined;
  if (!op) return undefined;
  if (typeof upstreamNode.targetFormat === 'string' && upstreamNode.targetFormat) {
    return upstreamNode.targetFormat.toLowerCase();
  }
  if (op === 'ocr' || op.startsWith('pdf.')) return 'pdf';
  if (op === 'metadata') return 'json';
  if (op === 'archive.create' || op === 'media.package' || op === 'pdf.split-pages') return 'zip';

  const nameCandidate =
    (typeof upstreamNode.filename === 'string' && upstreamNode.filename) ||
    (typeof upstreamNode.key === 'string' && upstreamNode.key) ||
    (typeof upstreamNode.url === 'string' && upstreamNode.url.split('?')[0].split('#')[0].split('/').pop()) ||
    undefined;

  if (nameCandidate) {
    const ext = nameCandidate.split('.').pop()?.toLowerCase();
    if (ext && ext !== nameCandidate) return ext;
  }
  return undefined;
}

function convertNodeReservedUnits(
  node: { op?: string; input?: string | string[]; targetFormat?: string; [key: string]: unknown },
  allNodes?: Readonly<Record<string, Record<string, unknown>>>
): number {
  if (!allNodes || !node.targetFormat) return declaredInputCount(node.input);
  let inputs: string[] = [];
  if (Array.isArray(node.input)) {
    inputs = node.input;
  } else if (typeof node.input === 'string') {
    inputs = [node.input];
  }
  if (inputs.length === 0) return 0;
  let sum = 0;
  for (const inputKey of inputs) {
    const upstream = allNodes[inputKey];
    const sourceExt = staticallyKnownOutputFormat(upstream);
    sum += sourceExt ? baseCredits(sourceExt, node.targetFormat) : 1;
  }
  return sum;
}

/**
 * The units a node of `op` that names `input` reserves when its graph is submitted, by the rule it is charged by: a node
 * charged per output one for each input it declares (the most it charges when each input holds one file), a `once` node
 * one, a `free` node none.
 */
export function graphNodeReservedUnits(
  node: { op?: string; input?: string | string[]; targetFormat?: string; [key: string]: unknown },
  allNodes?: Readonly<Record<string, Record<string, unknown>>>
): number {
  const rule = chargeRuleOf(node.op);
  if (rule === 'per-output' || rule === 'per-gained-output') {
    if (node.op === 'convert' && allNodes) {
      return convertNodeReservedUnits(node, allNodes);
    }
    return declaredInputCount(node.input);
  }
  return rule === 'once' ? 1 : 0;
}

/**
 * Whether a node of `op` is charged for each output, so that an input holding several files (an unpacked archive) makes
 * it charge more than it reserved.
 */
export function isChargedPerOutput(op: string | undefined): boolean {
  const rule = chargeRuleOf(op);
  return rule === 'per-output' || rule === 'per-gained-output';
}

/**
 * The units a graph of `nodes` reserves when it is submitted (`graphNodeReservedUnits`). A node whose inputs hold more
 * files than it declares adds the rest to the reservation when it starts.
 */
export function graphReservationUnits(
  nodes: Readonly<Record<string, { op?: string; input?: string | string[]; targetFormat?: string; [key: string]: unknown }>>
): number {
  let units = 0;
  const allNodes = nodes as Readonly<Record<string, Record<string, unknown>>>;
  for (const node of Object.values(nodes)) units += graphNodeReservedUnits(node, allNodes);
  return units;
}

/** Operations whose output format must be named by the caller; none of them has a default. */
export const TARGET_FORMAT_REQUIRED_OPERATIONS: ReadonlySet<GraphOperation> = new Set<GraphOperation>([
  'convert',
  'thumbnail',
  'merge',
  'archive.create',
  'capture.website',
]);

/** Formats a thumbnail node can produce. */
export const THUMBNAIL_FORMATS: ReadonlySet<string> = new Set(['jpg', 'png', 'webp']);

/** Formats a capture.website node can produce. */
export const CAPTURE_FORMATS_LIST: readonly string[] = ['pdf', 'png', 'jpg'];

/** Formats a metadata.write node can write into without changing more than the metadata of the file. */
export const METADATA_WRITE_FORMATS: readonly string[] = ['jpg', 'jpeg', 'png', 'pdf', 'webp', 'tif', 'tiff', 'mp4', 'mp3'];

/** Fewest distinct inputs a merge node needs; with one input there is nothing to merge. */
export const MIN_MERGE_INPUTS = 2;

/** Formats a merge node can produce; `pdf` also accepts convertible non-PDF inputs and converts them before merging. */
export const MERGE_FORMATS: ReadonlySet<string> = new Set(['pdf', 'txt']);

/** Archive formats an archive.create node can produce. */
export const ARCHIVE_CREATE_FORMATS: ReadonlySet<string> = new Set(['zip', 'tar', 'tar.gz', 'tar.bz2', '7z']);

/** Output of a media.package node: the playlist or manifest and every segment, in one ZIP. */
export const MEDIA_PACKAGE_OUTPUT_FORMAT = 'zip';

/** Output of a pdf.split-pages node: the parts, one PDF each, in one ZIP. */
export const PDF_SPLIT_OUTPUT_FORMAT = 'zip';

/** Allowed output formats for operations limited to a fixed set. */
export const RESTRICTED_OUTPUT_FORMATS: Readonly<Partial<Record<GraphOperation, ReadonlySet<string>>>> = {
  thumbnail: THUMBNAIL_FORMATS,
  'capture.website': new Set(CAPTURE_FORMATS_LIST),
  merge: MERGE_FORMATS,
  'archive.create': ARCHIVE_CREATE_FORMATS,
  'media.package': new Set([MEDIA_PACKAGE_OUTPUT_FORMAT]),
};

/** Output format of operations that always produce the same format. */
export const FIXED_OUTPUT_FORMATS: Readonly<Partial<Record<GraphOperation, string>>> = {
  ocr: 'pdf',
  metadata: 'json',
  'media.package': MEDIA_PACKAGE_OUTPUT_FORMAT,
  'pdf.split-pages': PDF_SPLIT_OUTPUT_FORMAT,
};

/** Operations accepted by the legacy linear pipeline-task adapter. */
export const LEGACY_TASK_OPERATIONS: ReadonlySet<string> = new Set([
  'convert',
  'ocr',
  'optimize',
  'thumbnail',
  'media.thumbnail',
  'archive',
  'archive/create',
  'archive.create',
  'metadata',
  'export/url',
]);

/** The spelling of the operations whose graph name has a dot, as a named task names them. */
export const NAMED_TASK_SLASH_OPERATIONS = {
  'import/url': 'import.url',
  'import/upload': 'import.upload',
  'import/base64': 'import.base64',
  'import/raw': 'import.raw',
  'archive/create': 'archive.create',
  'archive/extract': 'archive.extract',
  'import/s3': 'import.s3',
  'import/gcs': 'import.gcs',
  'import/azure-blob': 'import.azure-blob',
  'import/sftp': 'import.sftp',
  'import/webdav': 'import.webdav',
  'import/swift': 'import.swift',
  'export/s3': 'export.s3',
  'export/gcs': 'export.gcs',
  'export/azure-blob': 'export.azure-blob',
  'export/sftp': 'export.sftp',
  'export/webdav': 'export.webdav',
  'export/swift': 'export.swift',
  'metadata/write': 'metadata.write',
  'capture/website': 'capture.website',
} as const satisfies Record<string, GraphOperation>;

/** The graph operations a named task cannot name directly: its imports, archives and exports take the slash spelling. */
export const NAMED_TASK_SLASH_ONLY: ReadonlySet<string> = new Set<GraphOperation>([
  'import.url',
  'import.upload',
  'import.base64',
  'import.raw',
  'import.s3',
  'import.gcs',
  'import.azure-blob',
  'import.sftp',
  'import.webdav',
  'import.swift',
  'archive.create',
  'archive.extract',
  'metadata.write',
  'capture.website',
  'export.url',
  'export.s3',
  'export.gcs',
  'export.azure-blob',
  'export.sftp',
  'export.webdav',
  'export.swift',
  'export.internal',
]);

/** Every `operation` a named task accepts. */
export const NAMED_TASK_OPERATIONS: readonly string[] = [
  ...Object.keys(NAMED_TASK_SLASH_OPERATIONS),
  ...GRAPH_OPERATIONS.filter((op) => !NAMED_TASK_SLASH_ONLY.has(op)),
  'export/url',
];

/** Returns the canonical operation for a canonical or legacy name, or undefined when unknown. */
export function canonicalGraphOperation(raw: unknown): GraphOperation | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  if (isGraphOperation(raw)) {
    return raw;
  }
  return LEGACY_GRAPH_OPERATION_ALIASES[raw];
}

/** The requested output format of a node, from `targetFormat` or the thumbnail option. */
export function requestedTargetFormat(node: {
  targetFormat?: unknown;
  options?: { thumbnail?: { format?: unknown } };
}): string | undefined {
  const raw = node.targetFormat ?? node.options?.thumbnail?.format;
  if (typeof raw !== 'string') {
    return undefined;
  }
  const clean = raw.toLowerCase().trim().replace(/^\./, '');
  return clean || undefined;
}
