import { buildCompoundFile } from './helpers/cfb-craft';
import { afterAll, afterEach, beforeAll, beforeEach, describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import JSZip from 'jszip';
import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';
import { FORMAT_REGISTRY } from '../src/lib/registry';
import { convertFile } from '../src/lib/conversions';
import { dispatchConversion } from '../src/lib/conversions/dispatch';
import { probeNativeEngines } from '../src/worker/engines';
import { convertOffice } from '../src/lib/conversions/office';
import { convertDocument } from '../src/lib/conversions/document';
import { compressXz, create7zArchive, createTarArchive } from '../src/lib/conversions/archive';
import { ConversionFailedError, EngineUnavailableError, UnsupportedTargetError } from '../src/lib/types';
import { OracleToolMissingError, getOracleToolPath } from './helpers/differential-oracle';
import { withMissingBinary } from './helpers/native-tools';
import { skipUnless, skipWithoutTools } from './helpers/strict-skip';
import { buildStoredRar4 } from './helpers/rar4-stored';
import { buildStoredAlz } from './helpers/alz-archive';
import { buildArcArchive } from './helpers/arc-archive';
import { buildStoredAce } from './helpers/ace-archive';
import { buildPcd, buildRawPsb } from './helpers/image-format-builders';
import { simpleRocketBook } from './helpers/rocketbook-builder';
import { compressLzw } from './helpers/unix-compress';
import { readPiFrame, readX3fContainer } from './helpers/raw-container-oracle';
import { buildDfont, buildMacBinary, buildTrueTypeFont } from './helpers/mac-font-containers';
import { buildOtf, cs } from './helpers/cff-font-builder';
import { buildPfa, buildPfb, rectangleGlyph } from './helpers/type1-builder';
import { buildPatchExr, buildPatchUltraHdr } from './helpers/hdr-test-images';
import { buildWordBinary } from './helpers/word-binary-builder';
import { buildMobi, buildMobiFromBytes } from './helpers/mobi-builder';
import { isCalibreOnlyPair } from '../src/lib/conversions/calibre-ebook-targets';
import { isPandocPair } from '../src/lib/conversions/pandoc-pairs';
import { buildAzw4, textPdf } from './helpers/print-replica-builder';
import { loadConformanceDurations, partOfKey, planConformanceParts } from '../scripts/ci-conformance-parts.mjs';
import { buildPptBinary } from './helpers/ppt-binary-builder';
import { ensureSample } from '../bench/corpora';
import { pinnedDwgSample } from './helpers/dwg-samples';
import { pinnedDgnSample } from './helpers/dgn-samples';
import { isOfficeSuiteOnlySource, officeReadingFormat } from '../src/lib/conversions/office/office-suite-sources';
import { countSubtitleCues, isSubtitleFormat, type SubtitleFormat } from '../src/lib/subtitle-structure';
import { realworldSampleBytes } from './helpers/realworld-sample';
import { singlePage } from './helpers/djvu-builder';

/**
 * Registry/engine conformance gate.
 *
 * Every source -> target pair advertised by FORMAT_REGISTRY must reach a real engine path.
 * Each pair is dispatched through convertFile with small probe inputs; a pair fails only when
 * the engine rejects it with a routing error ("no code path for this pair"). Parse errors,
 * missing native tools, and other input-dependent failures do not count either way.
 *
 * Every entry point converts through the shared dispatcher, which tries a native engine route
 * (LibreOffice, Poppler) before the in-process engine. A pair listed in NATIVE_ENGINE_PAIRS has
 * no in-process path: it counts as routed only because the dedicated suite below proves that the
 * dispatcher converts it with the native tool installed, and fails with EngineUnavailableError
 * (never a routing error) without it. Without the tool, that suite records an explicit skip.
 *
 * The routing-error classifier below is authored by hand from the engines' fail-closed
 * messages; it is not derived from the registry or the dispatcher, so the expected outcome
 * ("zero routing errors") cannot be produced by the code under test agreeing with itself.
 */

const ROUTING_ERROR_PATTERNS: readonly RegExp[] = [
  /^Unsupported (?:[\w/]+ )?conversion from /,
  /^Unsupported office conversion: target iWork format /,
  /^Unsupported (?:SVG|DXF) target conversion: /,
  /^Unsupported 3D CAD target: /,
  /^Unsupported image target format: /,
  /^Unsupported target font format: /,
  /^Unsupported archive target format /,
  /^Unsupported binary or compressed format '\.[^']+' for text extraction/,
  /^Unsupported CAD format: DWG binary encoder unavailable/,
];

/** The typed error the in-process archive engine raises for a format that only the native 7-Zip engine reads. */
const SEVEN_ZIP_ENGINE_MESSAGE = /^Engine '7-Zip' is unavailable: reading \.[\w.]+ archives needs the native 7-Zip engine$/;

function isRoutingError(err: unknown): boolean {
  if (err instanceof UnsupportedTargetError) return true;
  const message = err instanceof Error ? err.message : String(err);
  return ROUTING_ERROR_PATTERNS.some((pattern) => pattern.test(message));
}

/**
 * The dispatcher sends any pair with an audio or video target to the media transcoder. A
 * document, office or archive source has no stream it could demux, and an image has no audio
 * stream, so such pairs reach FFmpeg with nothing to transcode. Judged from registry
 * categories alone, before any probe runs.
 */
function isMediaTranscoderMisroute(source: string, target: string): boolean {
  const sourceCategory = FORMAT_REGISTRY[source].category;
  const targetCategory = FORMAT_REGISTRY[target].category;
  if (MEDIA_CATEGORIES.has(sourceCategory)) return false;
  if (targetCategory === 'audio') return true;
  return targetCategory === 'video' && sourceCategory !== 'image';
}

const PROBE_TIMEOUT_MS = 20_000;
/** Decoding a 39-megapixel RAW sensor and encoding it (AVIF, GIF, PDF) takes far longer than a probe seed. */
const RAW_PROBE_TIMEOUT_MS = 180_000;
const RATCHET_TIMEOUT_MS = 1_800_000;
/** Upper bound on concurrent probes, whatever the machine offers. */
const MAX_PROBE_CONCURRENCY = 4;
const CATEGORY_TIMEOUT_MS = 600_000;
/** Per RAW source: its targets at the probe's per-pair ceiling, with headroom. */
const RAW_SOURCE_TIMEOUT_MS = 900_000;

/**
 * CONFORMANCE_PART=i/n runs part i of n: every work key (a registry pair `source->target`, a RAW sensor variant,
 * an audio target) belongs to exactly one part, and the checks that cover the whole registry run in part 1. The keys
 * are packed into the parts by their recorded duration (.github/ci/conformance-durations.json, planned by
 * scripts/ci-conformance-parts.mjs), with part 1 starting with the cost of the registry-wide checks; a key the plan
 * does not list goes to a part by its hash, so none can fall out. CI runs the parts in parallel jobs; unset, the
 * single part 1/1 runs everything.
 *
 * With CONFORMANCE_DURATIONS_OUT=<file> the run writes what each key cost, for `ci-conformance-parts.mjs --update`.
 */
const CONFORMANCE_PART_PATTERN = /^([1-9]\d*)\/([1-9]\d*)$/;
const [PART_INDEX, PART_COUNT] = ((): [number, number] => {
  const raw = process.env.CONFORMANCE_PART ?? '1/1';
  const match = CONFORMANCE_PART_PATTERN.exec(raw);
  const index = match ? Number(match[1]) : 0;
  const count = match ? Number(match[2]) : 0;
  if (!match || index > count) throw new Error(`CONFORMANCE_PART must be i/n with 1 <= i <= n, got "${raw}"`);
  return [index, count];
})();
const IS_FIRST_PART = PART_INDEX === 1;

/** Whether a work key belongs to this part. The plan is built once the RAW variant manifest is loaded, below. */
function inPart(key: string): boolean {
  return partOfKey(PART_PLAN, key, PART_COUNT) === PART_INDEX;
}
const MEDIA_CATEGORIES = new Set(['audio', 'video']);
const FIXTURE_ROOT = path.resolve(__dirname, 'fixtures');
// Real camera-RAW samples are loaded explicitly below from the fetched cache, never by extension.
const FIXTURE_SKIP_DIRS = new Set(['sigv4', 'raw']);
const FIXTURE_SKIP_FILES = new Set(['reference-formats.json', 'corpus-manifest.json']);

const PLAIN_TEXT = Buffer.from('# Probe heading\n\nFirst probe paragraph.\n\nSecond probe paragraph.\n', 'utf-8');
const CSV_TEXT = Buffer.from('name,count\nalpha,1\nbeta,2\n', 'utf-8');
const SVG_TEXT = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32">' +
    '<rect x="4" y="4" width="24" height="24" fill="#336699"/><line x1="0" y1="0" x2="32" y2="32" stroke="#000"/></svg>',
  'utf-8'
);

/** A hand-written SVG font whose glyph paths cover lines, a quadratic and a cubic curve and an arc. */
const SVG_FONT_SEED = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg"><defs><font horiz-adv-x="1000">' +
    '<font-face font-family="Probe Sans" units-per-em="1000" ascent="800" descent="-200"/>' +
    '<missing-glyph horiz-adv-x="500" d="M50 0 H450 V700 H50 Z"/>' +
    '<glyph unicode="A" horiz-adv-x="700" d="M0 0 L350 700 L700 0 Z"/>' +
    '<glyph unicode="B" horiz-adv-x="700" d="M100 0 V700 Q600 700 600 350 T100 0 Z"/>' +
    '<glyph unicode="C" horiz-adv-x="700" d="M100 100 C100 700 600 700 600 100 Z"/>' +
    '<glyph unicode="D" horiz-adv-x="800" d="M0 350 A350 350 0 1 1 700 350 A350 350 0 1 1 0 350 Z"/>' +
    '</font></defs></svg>',
  'utf-8'
);

function collectFixtures(dir: string, out: Map<string, Buffer[]>): void {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      if (!FIXTURE_SKIP_DIRS.has(name)) collectFixtures(full, out);
      continue;
    }
    if (FIXTURE_SKIP_FILES.has(name)) continue;
    const ext = path.extname(name).slice(1).toLowerCase();
    if (!ext) continue;
    const list = out.get(ext) ?? [];
    list.push(readFileSync(full));
    out.set(ext, list);
  }
}

const FIXTURES = new Map<string, Buffer[]>();
collectFixtures(FIXTURE_ROOT, FIXTURES);
const PNG_SEED = FIXTURES.get('png')![0];
const TAR_SEED = FIXTURES.get('tar')![0];
/** A three-block tar small enough for the compress writer's 9-bit codes (tests/helpers/unix-compress.ts). */
const SMALL_TAR_SEED = readFileSync(path.join(FIXTURE_ROOT, 'sample.tar'));
const ZIP_SEED = FIXTURES.get('zip')![0];
// The STEP seed is a real solid (a 20 mm cube written by Open CASCADE): the STEP, STP, IGES and IGS probes are converted by the kernel.
const STEP_SEED = readFileSync(path.join(FIXTURE_ROOT, 'sample.step'));
const DXF_SEED = FIXTURES.get('dxf')![0];
const VECTOR_PROBE_CATEGORIES = new Set(['image', 'vector', 'cad']);

/**
 * Real camera-RAW samples fetched by `npm run fixtures:raw` (public-domain files, verified by
 * size and SHA-256). A present but corrupt file is a hard error; an absent one is reported
 * through RAW_SAMPLES_MISSING so the RAW checks skip locally and fail under strict mode.
 */
const RAW_FIXTURE_DIR = path.join(FIXTURE_ROOT, 'raw');
const RAW_MANIFEST: readonly { format: string; filename: string; sha256: string; bytes: number }[] = JSON.parse(
  readFileSync(path.join(RAW_FIXTURE_DIR, 'manifest.json'), 'utf-8')
);
const RAW_SAMPLES = new Map<string, Buffer>();
const RAW_SAMPLES_MISSING: string[] = [];

/** Reads a cached sample, failing hard when it is present but does not match its manifest entry. */
function loadRawSample(name: string, entry: { format: string; sha256: string; bytes: number }): Buffer | null {
  const cached = path.join(RAW_FIXTURE_DIR, '.cache', `${name}.${entry.format}`);
  if (!existsSync(cached)) return null;
  const bytes = readFileSync(cached);
  if (bytes.length !== entry.bytes || createHash('sha256').update(bytes).digest('hex') !== entry.sha256) {
    throw new Error(`RAW sample ${name} does not match its manifest entry; delete tests/fixtures/raw/.cache and rerun npm run fixtures:raw`);
  }
  return bytes;
}

for (const entry of RAW_MANIFEST) {
  const bytes = loadRawSample(entry.format, entry);
  if (bytes) RAW_SAMPLES.set(entry.format, bytes);
  else RAW_SAMPLES_MISSING.push(entry.format);
}

/**
 * Further public-domain samples of formats whose sensor data comes in several encodings (older and newer
 * Sigma generations, more Raspberry Pi sensors), cached as `<format>-<variant>.<format>`.
 */
const RAW_VARIANT_MANIFEST: readonly { format: string; variant: string; sha256: string; bytes: number }[] = JSON.parse(
  readFileSync(path.join(RAW_FIXTURE_DIR, 'variants.json'), 'utf-8')
);
const RAW_VARIANT_SAMPLES = new Map<string, Buffer>();
for (const entry of RAW_VARIANT_MANIFEST) {
  const name = `${entry.format}-${entry.variant}`;
  const bytes = loadRawSample(name, entry);
  if (bytes) RAW_VARIANT_SAMPLES.set(name, bytes);
  else RAW_SAMPLES_MISSING.push(name);
}

/** Every work key of the gate: the registry pairs, the pairs of each RAW sensor variant, and the audio targets. */
function conformanceKeys(): string[] {
  const keys = new Set<string>();
  for (const [source, def] of Object.entries(FORMAT_REGISTRY)) {
    for (const target of def.targetFormats) {
      keys.add(`${source}->${target}`);
      if (MEDIA_CATEGORIES.has(def.category) && FORMAT_REGISTRY[target].category === 'audio') keys.add(`audio-target:${target}`);
    }
  }
  for (const entry of RAW_VARIANT_MANIFEST) {
    for (const target of FORMAT_REGISTRY[entry.format].targetFormats) keys.add(`${entry.format}-${entry.variant}->${target}`);
  }
  return [...keys];
}
const PART_PLAN = planConformanceParts(conformanceKeys(), loadConformanceDurations(), PART_COUNT);

const DURATIONS_OUT = process.env.CONFORMANCE_DURATIONS_OUT;
const recordedMs = new Map<string, number>();
/** Adds `ms` to the cost recorded for a work key (only when a recording was asked for). */
function recordCost(key: string, ms: number): void {
  if (DURATIONS_OUT) recordedMs.set(key, (recordedMs.get(key) ?? 0) + ms);
}
const FIRST_PART_COST_KEY = '@first-part';
/** Titles of the checks only part 1 runs; their cost is the load part 1 carries besides its share of the keys. */
const FIRST_PART_ONLY_TESTS: readonly RegExp[] = [
  /^recognizes engine routing rejections/,
  /^flags non-media sources/,
  /^rejects pairs the registry does not advertise/,
  /advertises none of its withdrawn targets$/,
  /^converts every toml pair/,
  /^lists the allowlist sorted/,
  /^has an intact sample for every RAW/,
  /^has a validator for every target/,
  /^lists only pairs the registry advertises/,
  /^lists every registry pair that calibre or pandoc converts/,
];
/** A test that converts one pair is named `<source> -> <target> ...`. */
const PAIR_TEST_NAME = /^(\S+) -> (\S+) /;
const testStartedAt = new Map<string, number>();
beforeEach(({ task }) => {
  if (DURATIONS_OUT) testStartedAt.set(task.id, performance.now());
});
afterEach(({ task }) => {
  const started = testStartedAt.get(task.id);
  if (!DURATIONS_OUT || started === undefined) return;
  const ms = performance.now() - started;
  if (FIRST_PART_ONLY_TESTS.some((pattern) => pattern.test(task.name))) {
    // The toml probes also count under their pair keys; the check itself is part 1's own work.
    recordCost(FIRST_PART_COST_KEY, ms);
    return;
  }
  const pair = PAIR_TEST_NAME.exec(task.name);
  if (pair) recordCost(`${pair[1]}->${pair[2]}`, ms);
});
afterAll(() => {
  if (!DURATIONS_OUT) return;
  // Every key this part runs is written, the ones that cost nothing as 0, so a key that never runs does not weigh the
  // median of the keys without an entry. Only part 1 has the registry-wide checks to report.
  const seconds = Object.fromEntries(conformanceKeys().filter(inPart).map((key) => [key, (recordedMs.get(key) ?? 0) / 1000]));
  const firstPart = IS_FIRST_PART ? { firstPartSeconds: (recordedMs.get(FIRST_PART_COST_KEY) ?? 0) / 1000 } : {};
  writeFileSync(DURATIONS_OUT, `${JSON.stringify({ ...firstPart, seconds }, null, 2)}\n`);
});

const STRICT_MODE = process.env.ORACLE_STRICT_MODE === '1';
/** Strict mode keeps the RAW checks enabled so that missing samples fail instead of skipping. */
const RAW_CHECKS_ENABLED = STRICT_MODE || RAW_SAMPLES_MISSING.length === 0;
/** Hand-authored from the camera families the registry advertises; the manifest must cover exactly these. */
const RAW_SOURCES = ['3fr', 'arw', 'cr2', 'cr3', 'crw', 'dcr', 'dng', 'erf', 'iiq', 'kdc', 'mos', 'mrw', 'nef', 'orf', 'pef', 'raf', 'raw', 'rw2', 'x3f'];
const RAW_SOURCE_SET: ReadonlySet<string> = new Set(RAW_SOURCES);
/**
 * Camera files LibRaw's distribution build cannot open (a Raspberry Pi frame, Sigma Foveon X3F) are decoded
 * in-process from their sensor data, so they convert with plain options and need no external engine.
 */
const IN_PROCESS_RAW_SOURCES: ReadonlySet<string> = new Set(['raw', 'x3f']);
/** Whether the native RAW engine (LibRaw `dcraw_emu`) is installed. */
const HAS_NATIVE_RAW_ENGINE = probeNativeEngines().dcrawEmu;

/** Plain options whenever a sensor decoder is available, so only real sensor decode resolves a pair. */
function rawSampleOptions(source: string): Record<string, unknown> {
  return HAS_NATIVE_RAW_ENGINE || IN_PROCESS_RAW_SOURCES.has(source) ? {} : { allowEmbeddedPreview: true };
}

/** Seed formats used to derive a structurally valid probe input for a source format. */
const DERIVATION_SEEDS: readonly { format: string; buffer: Buffer }[] = [
  { format: 'txt', buffer: PLAIN_TEXT },
  { format: 'md', buffer: PLAIN_TEXT },
  { format: 'csv', buffer: CSV_TEXT },
  { format: 'svg', buffer: SVG_TEXT },
  { format: 'png', buffer: PNG_SEED },
  { format: 'tar', buffer: TAR_SEED },
  { format: 'zip', buffer: ZIP_SEED },
  { format: 'step', buffer: STEP_SEED },
];

const NDJSON_TEXT = Buffer.from('{"name":"alpha","count":1}\n{"name":"beta","count":2}\n', 'utf-8');
// A YAML mapping: the CSV-derived YAML probe is a sequence, which a TOML document (a table) cannot hold.
const YAML_MAPPING_TEXT = Buffer.from('name: alpha\ncount: 1\ntags: [x, y]\n', 'utf-8');
const STL_TEXT = Buffer.from(
  [
    'solid probe',
    ...[
      ['0 0 0', '1 0 0', '0 1 0'],
      ['0 0 0', '0 1 0', '0 0 1'],
      ['0 0 0', '0 0 1', '1 0 0'],
      ['1 0 0', '0 0 1', '0 1 0'],
    ].map((tri) => ['facet normal 0 0 0', 'outer loop', ...tri.map((v) => `vertex ${v}`), 'endloop', 'endfacet'].join('\n')),
    'endsolid probe',
    '',
  ].join('\n'),
  'utf-8'
);
const OBJ_TEXT = Buffer.from(
  'v 0 0 0\nv 1 0 0\nv 0 1 0\nv 0 0 1\nf 1 2 3\nf 1 3 4\nf 1 4 2\nf 2 4 3\n',
  'utf-8'
);

/** The golden presentation with the content type of its main part switched to the template type. */
async function buildProbePotx(): Promise<Buffer> {
  const zip = await JSZip.loadAsync(readFileSync(path.join(FIXTURE_ROOT, 'golden', 'office', 'drawingml-shapes-presentation.pptx')));
  const types = await zip.file('[Content_Types].xml')!.async('string');
  zip.file('[Content_Types].xml', types.replace('presentationml.presentation.main+xml', 'presentationml.template.main+xml'));
  return zip.generateAsync({ type: 'nodebuffer' });
}

/** The golden package of the plain format with the content type of its main part switched to the variant's type. */
function buildProbeVariant(golden: string, plainMainType: string, variantMainType: string): () => Promise<Buffer> {
  return async () => {
    const zip = await JSZip.loadAsync(readFileSync(path.join(FIXTURE_ROOT, 'golden', 'office', golden)));
    const types = await zip.file('[Content_Types].xml')!.async('string');
    zip.file('[Content_Types].xml', types.replace(plainMainType, variantMainType));
    return zip.generateAsync({ type: 'nodebuffer' });
  };
}

const OPENXML = 'application/vnd.openxmlformats-officedocument';
const WORD_MAIN = `${OPENXML}.wordprocessingml.document.main+xml`;
const EXCEL_MAIN = `${OPENXML}.spreadsheetml.sheet.main+xml`;
const POWERPOINT_MAIN = `${OPENXML}.presentationml.presentation.main+xml`;

/** A scanned line of English text: the comic to text routes read the lettering with OCR, and a page without any is refused with a typed error. */
const LETTERED_PAGE = readFileSync(path.join(FIXTURE_ROOT, 'ocr', 'en_a__clean300.png'));

async function buildCbz(): Promise<Buffer> {
  const zip = new JSZip();
  zip.file('page-001.png', LETTERED_PAGE);
  zip.file('page-002.png', PNG_SEED);
  return zip.generateAsync({ type: 'nodebuffer' });
}

const FB2_PROBE =
  '<?xml version="1.0" encoding="UTF-8"?><FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0"><description><title-info><book-title>Probe</book-title></title-info></description>' +
  '<body><section><title><p>Probe heading</p></title><p>First probe paragraph.</p><p>Second probe paragraph.</p></section></body></FictionBook>';

async function buildProbeZip(name: string, content: string): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(name, content);
  return zip.generateAsync({ type: 'nodebuffer' });
}

async function buildProbeCbc(): Promise<Buffer> {
  const volume = new JSZip();
  volume.file('page-001.png', LETTERED_PAGE);
  const collection = new JSZip();
  collection.file('comics.txt', 'volume.cbz:Probe volume\n');
  collection.file('volume.cbz', await volume.generateAsync({ type: 'nodebuffer' }));
  return collection.generateAsync({ type: 'nodebuffer' });
}

/** Bytes of an ICONDIR header and of one ICONDIRENTRY. */
const ICON_DIR_BYTES = 6;
const ICON_ENTRY_BYTES = 16;
/** ICONDIR resource type of a cursor (1 is an icon). */
const CURSOR_RESOURCE_TYPE = 2;

/**
 * A one-image cursor wrapping the PNG seed, laid out by hand from the ICO/CUR directory format: ICONDIR (reserved 0,
 * type 2, count 1), one ICONDIRENTRY (width and height bytes, where 0 means 256, hotspot 0,0, payload size and
 * offset) and the PNG payload, which the format allows in place of a DIB.
 */
async function cursorFromPngSeed(): Promise<Buffer> {
  const { width, height } = await sharp(PNG_SEED).metadata();
  const header = Buffer.alloc(ICON_DIR_BYTES + ICON_ENTRY_BYTES);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(CURSOR_RESOURCE_TYPE, 2);
  header.writeUInt16LE(1, 4);
  header[ICON_DIR_BYTES] = width! >= 256 ? 0 : width!;
  header[ICON_DIR_BYTES + 1] = height! >= 256 ? 0 : height!;
  header.writeUInt32LE(PNG_SEED.length, ICON_DIR_BYTES + 8);
  header.writeUInt32LE(header.length, ICON_DIR_BYTES + 12);
  return Buffer.concat([header, PNG_SEED]);
}

function buildProbeMobi(): Buffer {
  return buildMobiFromBytes(Buffer.from('<html><body><h1>Probe heading</h1><p>First probe paragraph.</p></body></html>', 'utf-8'), { compress: false });
}

/** The single-file Open eBook package the reader takes: the text sits in `<text>`, since no writer of the product makes a source of this format any more. */
const OEB_PROBE_PACKAGE = '<?xml version="1.0"?><package><text><![CDATA[Probe heading\n\nFirst probe paragraph.]]></text></package>';

const COMIC_PROBE_PAGES = [{ filename: 'page-001.png', buffer: LETTERED_PAGE }, { filename: 'page-002.png', buffer: PNG_SEED }];

/** Small hand-built inputs for source families with no fixture and no derivation seed. */
const EXTRA_PROBES: Readonly<Record<string, () => Buffer | Promise<Buffer>>> = {
  // An Outlook message is a compound file of MAPI property streams (MS-OXMSG): a property header and a Unicode subject are enough.
  msg: () => buildCompoundFile([{ name: '__properties_version1.0', data: Buffer.alloc(32) }, { name: '__substg1.0_0037001F', data: Buffer.from('Probe\u0000', 'utf16le') }]),
  ndjson: () => NDJSON_TEXT,
  jsonl: () => NDJSON_TEXT,
  // A DWF stream of release 0.55 written from the W2D record layouts (a line, a circle and a text): the reader of entry 524 draws it.
  dwf: () => Buffer.from("(DWF V00.55)(Line 0 0 1000 500)(Circle 500 250 200)(Text 100 100 'probe')", 'latin1'),
  // A DWFx package is a ZIP/XPS document: the probe is the real pinned drawing of the real-world corpus.
  dwfx: async () => realworldSampleBytes('aspose-cad-tyrannosaurus.dwfx'),
  // DWS and DWT are DWG containers: like a DWG, they start with a release code the reader decodes.
  dws: async () => readFileSync(await ensureSample(pinnedDwgSample('dwg-gdal-circles-2000.dwg'))),
  dwt: async () => readFileSync(await ensureSample(pinnedDwgSample('dwg-gdal-circles-2000.dwg'))),
  // The pictures that command-line decoders read (docs/policy-decisions.md, section 38) are judged by their format, not by their name:
  // a PNG under their name is refused, so each needs a file of its own. The small ones are in fixtures/images (a HEIC written by
  // libheif's encoder, JPEG 2000 written by OpenJPEG's, the Netpbm, TGA, PCX and DDS ones written from the format documents);
  // a GIMP project has no writer here, so a real file of the real-world corpus (fetched by digest) is the probe.
  heif: () => readFileSync(path.join(FIXTURE_ROOT, 'images', 'heic-quarter-turn.heic')),
  hif: () => readFileSync(path.join(FIXTURE_ROOT, 'images', 'heic-quarter-turn.heic')),
  // ICB, VDA and VST are TGA files under the names of the Truevision boards.
  icb: () => readFileSync(path.join(FIXTURE_ROOT, 'images', 'probe.tga')),
  vda: () => readFileSync(path.join(FIXTURE_ROOT, 'images', 'probe.tga')),
  vst: () => readFileSync(path.join(FIXTURE_ROOT, 'images', 'probe.tga')),
  xcf: () => realworldSampleBytes('cc-logo.xcf'),
  cur: cursorFromPngSeed,
  yaml: () => YAML_MAPPING_TEXT,
  yml: () => YAML_MAPPING_TEXT,
  stl: () => STL_TEXT,
  obj: () => OBJ_TEXT,
  gz: () => gzipSync(PLAIN_TEXT),
  // SVGZ is gzip-compressed SVG; plain SVG text is not a valid .svgz input.
  svgz: () => gzipSync(SVG_TEXT),
  tgz: () => gzipSync(TAR_SEED),
  'tar.gz': () => gzipSync(TAR_SEED),
  cbz: buildCbz,
  // A comic RAR archive and a Mobipocket book under its Palm name: the same pages and the same book as the CBZ and MOBI probes.
  cbr: () => buildStoredRar4([{ name: 'page-001.png', data: LETTERED_PAGE }, { name: 'page-002.png', data: PNG_SEED }]),
  // The other comic archives: the pages of the CBR probe packed as 7z and as TAR.
  cb7: () => create7zArchive(COMIC_PROBE_PAGES).buffer,
  cbt: () => createTarArchive(COMIC_PROBE_PAGES).buffer,
  // A Photoshop Large Document is read by the PSD coder of ImageMagick, which refuses a PNG under its name.
  psb: () => buildRawPsb(2, 2, [{ r: 255, g: 0, b: 0 }, { r: 0, g: 255, b: 0 }, { r: 0, g: 0, b: 255 }, { r: 255, g: 255, b: 0 }]),
  // JPF is a JP2 box structure (the extended Part 2 profile), so the JP2 probe is a valid file of it too.
  jpf: () => readFileSync(path.join(FIXTURE_ROOT, 'images', 'probe.jp2')),
  // A Photo CD Image Pac has no fixture: the base resolution is 768x512 YCC, built from the format layout.
  pcd: () => buildPcd(Array.from({ length: 768 * 512 }, () => ({ y: 128, cb: 128, cr: 128 }))),
  prc: buildProbeMobi,
  // E-book sources are read by their container layout, so each probe is a hand-built container with real content:
  // a MOBI (the probe of AZW and AZW3 too) whose text record holds HTML, an OEB package that carries its text, a Print Replica book around a pdf-lib PDF, a collection of one comic
  // volume whose page is a scanned line of English text (the OCR route needs lettering to recognise), FictionBook
  // XML, and the HTMLZ and TXTZ ZIP wrappers.
  azw: buildProbeMobi,
  azw3: buildProbeMobi,
  mobi: buildProbeMobi,
  oeb: () => Buffer.from(OEB_PROBE_PACKAGE, 'utf-8'),
  azw4: async () => buildAzw4([await textPdf(['Probe heading', 'First probe paragraph'])]),
  cbc: buildProbeCbc,
  fb2: () => Buffer.from(FB2_PROBE, 'utf-8'),
  rb: () => simpleRocketBook('<HTML><BODY><H1>Probe heading</H1><P>First probe paragraph.</P></BODY></HTML>'),
  htmlz: () => buildProbeZip('index.html', '<html><head><title>Probe</title></head><body><h1>Probe heading</h1><p>First probe paragraph.</p></body></html>'),
  txtz: () => buildProbeZip('index.txt', 'Probe heading\n\nFirst probe paragraph.\n'),
  // Legacy Office sources are read through their own record structure, so the probes are hand-written
  // documents from tests/helpers (a Word piece table and a PowerPoint record tree), not plain text.
  doc: () => buildWordBinary({ pieces: [{ text: 'Probe heading\rFirst probe paragraph.\r', compressed: true }] }),
  ppt: () => buildPptBinary({ slides: [{ shapes: [{ chars: 'Probe slide title' }, { chars: 'First probe bullet' }] }] }),
  // Templates and slide shows are the file layout of a plain format under another extension: a Word template is a Word
  // document, a PowerPoint slide show a presentation, an OpenDocument template a package with the template mimetype.
  dot: () => buildWordBinary({ pieces: [{ text: 'Probe heading\rFirst probe paragraph.\r', compressed: true }] }),
  pps: () => buildPptBinary({ slides: [{ shapes: [{ chars: 'Probe slide title' }, { chars: 'First probe bullet' }] }] }),
  pot: () => buildPptBinary({ slides: [{ shapes: [{ chars: 'Probe slide title' }, { chars: 'First probe bullet' }] }] }),
  ott: () => withOpenDocumentMimetype('odt', 'application/vnd.oasis.opendocument.text-template'),
  otp: () => withOpenDocumentMimetype('odp', 'application/vnd.oasis.opendocument.presentation-template'),
  ots: () => withOpenDocumentMimetype('ods', 'application/vnd.oasis.opendocument.spreadsheet-template'),
  // The OpenXPS writer of the product is what makes a probe package; the reader takes both XPS variants by their parts.
  oxps: () => requireDerived('xps'),
  rtf: () => Buffer.from('{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0 Times New Roman;}}Probe heading\\par First probe paragraph.\\par}', 'latin1'),
  // A template is a presentation package whose main part has the template content type.
  potx: buildProbePotx,
  // The macro-enabled, template and slideshow variants are the golden package of their plain format with the main part's
  // content type of the variant (ECMA-376 Part 1 and the Microsoft Office content types).
  docm: buildProbeVariant('multi-column-annotated.docx', WORD_MAIN, 'application/vnd.ms-word.document.macroEnabled.main+xml'),
  dotx: buildProbeVariant('multi-column-annotated.docx', WORD_MAIN, `${OPENXML}.wordprocessingml.template.main+xml`),
  dotm: buildProbeVariant('multi-column-annotated.docx', WORD_MAIN, 'application/vnd.ms-word.template.macroEnabledTemplate.main+xml'),
  xlsm: buildProbeVariant('multi-sheet-enterprise.xlsx', EXCEL_MAIN, 'application/vnd.ms-excel.sheet.macroEnabled.main+xml'),
  xltx: buildProbeVariant('multi-sheet-enterprise.xlsx', EXCEL_MAIN, `${OPENXML}.spreadsheetml.template.main+xml`),
  xltm: buildProbeVariant('multi-sheet-enterprise.xlsx', EXCEL_MAIN, 'application/vnd.ms-excel.template.macroEnabled.main+xml'),
  pptm: buildProbeVariant('drawingml-shapes-presentation.pptx', POWERPOINT_MAIN, 'application/vnd.ms-powerpoint.presentation.macroEnabled.main+xml'),
  potm: buildProbeVariant('drawingml-shapes-presentation.pptx', POWERPOINT_MAIN, 'application/vnd.ms-powerpoint.template.macroEnabled.main+xml'),
  ppsx: buildProbeVariant('drawingml-shapes-presentation.pptx', POWERPOINT_MAIN, `${OPENXML}.presentationml.slideshow.main+xml`),
  ppsm: buildProbeVariant('drawingml-shapes-presentation.pptx', POWERPOINT_MAIN, 'application/vnd.ms-powerpoint.slideshow.macroEnabled.main+xml'),
  // A tar.bz2 is a valid bzip2 stream, and a zst archive a valid Zstandard frame.
  'tar.bz': () => requireDerived('tar.bz2'),
  // Java packages are ZIP files; a tar compressed with compress is an LZW stream (the builder is checked against gzip in
  // archive-seven-zip-only-sources.test.ts).
  jar: () => ZIP_SEED,
  war: () => ZIP_SEED,
  ear: () => ZIP_SEED,
  'tar.z': () => compressLzw(SMALL_TAR_SEED),
  tz: () => compressLzw(SMALL_TAR_SEED),
  taz: () => compressLzw(SMALL_TAR_SEED),
  bz: () => requireDerived('tar.bz2'),
  bz2: () => requireDerived('tar.bz2'),
  tbz: () => requireDerived('tar.bz2'),
  tbz2: () => requireDerived('tar.bz2'),
  zstd: () => requireDerived('zst'),
  tzst: () => requireDerived('zst'),
  xz: () => compressXz(PLAIN_TEXT),
  txz: () => compressXz(TAR_SEED),
  'tar.xz': () => compressXz(TAR_SEED),
  'tar.7z': () => create7zArchive([{ filename: 'probe.tar', buffer: TAR_SEED }]).buffer,
  // SVG fonts (also read from the plain svg extension) need glyph paths to become outlines.
  svg: () => SVG_FONT_SEED,
  svgfont: () => SVG_FONT_SEED,
  // Font probes need real outlines: a font without glyf or CFF glyphs makes conversion fail closed, which
  // the gate would read as inconclusive. Both seeds come from the independent writers in tests/helpers.
  ttf: () => FONT_TTF_SEED,
  otf: () => FONT_OTF_SEED,
  // PostScript Type 1 probes: a .notdef and one letter, from the independent Type 1 writer; FontForge reads them in the worker.
  pfa: () => buildPfa(FONT_TYPE1_GLYPHS),
  pfb: () => buildPfb(FONT_TYPE1_GLYPHS),
  // Web font containers wrapped around the TrueType seed.
  woff: () => wrapFontSeed('woff'),
  woff2: () => wrapFontSeed('woff2'),
  eot: () => wrapFontSeed('eot'),
  rar: () => buildStoredRar4([{ name: 'probe.txt', data: PLAIN_TEXT }]),
  alz: () => buildStoredAlz([{ name: 'probe.txt', data: PLAIN_TEXT }]),
  arc: () => buildArcArchive([{ name: 'probe.txt', data: PLAIN_TEXT }]),
  ace: () => buildStoredAce([{ name: 'probe.txt', data: PLAIN_TEXT }]),
  // LHA is LZH under its other name. The ISO, CAB, ARJ, RPM, DEB, CPIO, DMG, IMG, LZMA and Z sources are
  // seeded by the same-extension files in fixtures/archive-sources, all written by tools other than 7-Zip.
  lha: () => readFileSync(path.join(FIXTURE_ROOT, 'archive-sources', 'probe.lzh')),
  lzh: () => readFileSync(path.join(FIXTURE_ROOT, 'archive-sources', 'probe.lzh')),
  // TLZ is an LZMA stream under its short tarball name.
  tlz: () => readFileSync(path.join(FIXTURE_ROOT, 'archive-sources', 'long.txt.lzma')),
  // lzip and lzop files are seeded by their extensions (lz, lzo); the tarball names are the lzop file of a tar.
  'tar.lzo': () => readFileSync(path.join(FIXTURE_ROOT, 'archive-sources', 'tree.tar.lzo')),
  tzo: () => readFileSync(path.join(FIXTURE_ROOT, 'archive-sources', 'tree.tar.lzo')),
  // Macintosh font containers wrapping a hand-built TrueType font.
  dfont: () => buildDfont([buildTrueTypeFont({ family: 'Probe Sans' })]),
  bin: () => buildMacBinary({ resourceFork: buildDfont([buildTrueTypeFont({ family: 'Probe Sans' })]) }),
  // HDR sources need a structurally valid OpenEXR file and an Ultra HDR JPEG with a gain map; both
  // come from independent writers in tests/helpers, not from the engine's own encoders.
  exr: () => buildPatchExr('half'),
  ultrahdr: () => buildPatchUltraHdr(),
  // A DWG is read by the DWG reader, which refuses everything that is not a DWG of a release it decodes, so the probe is a real
  // drawing: three circles, AutoCAD 2000, a pinned sample of an open-source test set (fetched by digest, never committed).
  dwg: async () => readFileSync(await ensureSample(pinnedDwgSample('dwg-gdal-circles-2000.dwg'))),
  // A DGN probe is a real design file of each generation read by the pinned DGN reader; the V8 file is a compound file with the Dgn~H stream.
  dgn: async () => readFileSync(await ensureSample(pinnedDgnSample('dgn-gdal-test_dgnv8.dgn'))),
  // Independently authored binary/XML probes from public specs for WBMP, PDF/A, OpenXML/Flat-ODF aliases, and legacy worksheets.
  wbmp: () => Buffer.from([0x00, 0x00, 0x02, 0x02, 0xc0, 0x80]),
  pdfa: () => readFileSync(path.join(FIXTURE_ROOT, 'sample.pdf')),
  presentation: () => readFileSync(path.join(FIXTURE_ROOT, 'golden', 'office', 'drawingml-shapes-presentation.pptx')),
  fods: () =>
    Buffer.from(
      '<?xml version="1.0" encoding="UTF-8"?><office:document xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" office:version="1.2" office:mimetype="application/vnd.oasis.opendocument.spreadsheet"><office:body><office:spreadsheet><table:table table:name="Sheet1"><table:table-row><table:table-cell office:value-type="string"><text:p>name</text:p></table:table-cell><table:table-cell office:value-type="string"><text:p>count</text:p></table:table-cell></table:table-row><table:table-row><table:table-cell office:value-type="string"><text:p>alpha</text:p></table:table-cell><table:table-cell office:value-type="float" office:value="1"><text:p>1</text:p></table:table-cell></table:table-row></table:table></office:spreadsheet></office:body></office:document>',
      'utf-8'
    ),
  fodp: () =>
    Buffer.from(
      '<?xml version="1.0" encoding="UTF-8"?><office:document xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" office:version="1.2" office:mimetype="application/vnd.oasis.opendocument.presentation"><office:body><office:presentation><draw:page draw:name="page1"><draw:frame><draw:text-box><text:p>Probe slide</text:p></draw:text-box></draw:frame></draw:page></office:presentation></office:body></office:document>',
      'utf-8'
    ),
  dif: () =>
    Buffer.from(
      'TABLE\n0,1\n""\nVECTORS\n0,2\n""\nTUPLES\n0,2\n""\nDATA\n0,0\n""\n-1,0\nBOT\n1,0\n"name"\n1,0\n"count"\n-1,0\nBOT\n1,0\n"alpha"\n0,1\nV\n-1,0\nEOD\n',
      'utf-8'
    ),
  slk: () =>
    Buffer.from(
      'ID;PCALCOOO32\nB;Y2;X2\nC;Y1;X1;K"name"\nC;Y1;X2;K"count"\nC;Y2;X1;K"alpha"\nC;Y2;X2;K1\nE\n',
      'utf-8'
    ),
  dbf: () => buildProbeDbf(),
  wk1: () => buildProbeLotus(0x0406),
  wks: () => buildProbeLotus(0x0404),
};

function buildProbeDbf(): Buffer {
  const headerSize = 97;
  const recordSize = 16;
  const recordCount = 2;
  const buf = Buffer.alloc(headerSize + recordCount * recordSize + 1, 0x20);
  buf[0] = 0x03;
  buf[1] = 26;
  buf[2] = 11;
  buf[3] = 26;
  buf.writeUInt32LE(recordCount, 4);
  buf.writeUInt16LE(headerSize, 8);
  buf.writeUInt16LE(recordSize, 10);
  buf.write('NAME', 32, 'ascii');
  buf[43] = 0x43;
  buf[48] = 10;
  buf.write('QTY', 64, 'ascii');
  buf[75] = 0x4e;
  buf[80] = 5;
  buf[96] = 0x0d;
  let off = headerSize;
  for (const [n, q] of [
    ['alpha', '1'],
    ['beta', '2'],
  ]) {
    buf[off] = 0x20;
    buf.write(n.padEnd(10, ' '), off + 1, 'ascii');
    buf.write(q.padStart(5, ' '), off + 11, 'ascii');
    off += recordSize;
  }
  buf[off] = 0x1a;
  return buf;
}

function buildProbeLotus(revision: number): Buffer {
  const parts: Buffer[] = [];
  const rec = (op: number, body: Buffer) => {
    const h = Buffer.alloc(4);
    h.writeUInt16LE(op, 0);
    h.writeUInt16LE(body.length, 2);
    parts.push(h, body);
  };
  const bof = Buffer.alloc(2);
  bof.writeUInt16LE(revision, 0);
  rec(0x0000, bof);
  const label = (col: number, row: number, text: string) => {
    const b = Buffer.alloc(6 + text.length + 1);
    b[0] = 0xff;
    b.writeUInt16LE(col, 1);
    b.writeUInt16LE(row, 3);
    b[5] = 0x27;
    b.write(text, 6, 'ascii');
    b[6 + text.length] = 0x00;
    rec(0x000f, b);
  };
  const num = (col: number, row: number, v: number) => {
    const b = Buffer.alloc(13);
    b[0] = 0xff;
    b.writeUInt16LE(col, 1);
    b.writeUInt16LE(row, 3);
    b.writeDoubleLE(v, 5);
    rec(0x000e, b);
  };
  label(0, 0, 'name');
  label(1, 0, 'count');
  label(0, 1, 'alpha');
  num(1, 1, 1);
  rec(0x0001, Buffer.alloc(0));
  return Buffer.concat(parts);
}

/** TrueType probe font: glyf/loca outlines for A, B and C, mapped in the cmap. */
const FONT_TTF_SEED = buildTrueTypeFont({ family: 'Probe Sans' });

/** PostScript Type 1 probe glyphs: .notdef and a letter drawn as rectangles. */
const FONT_TYPE1_GLYPHS = [rectangleGlyph('.notdef', 500, 50, 400, 700), rectangleGlyph('A', 600, 40, 300, 650)];

/** OpenType probe font: a CFF charstring rectangle mapped to U+0041 in the cmap. */
const FONT_OTF_SEED = buildOtf({
  family: 'Probe Sans CFF',
  glyphs: [
    { charstring: cs('endchar'), advance: 500, lsb: 0 },
    { charstring: cs(100, 0, 'rmoveto', 400, 700, -400, 'hlineto', 'endchar'), advance: 600, lsb: 100 },
  ],
  codePoints: [0x41],
  cff: { defaultWidthX: 600, nominalWidthX: 0 },
});

async function wrapFontSeed(target: 'woff' | 'woff2' | 'eot'): Promise<Buffer> {
  return (await convertFile(FONT_TTF_SEED, 'ttf', target, {}, 'probe.ttf')).buffer;
}

/** An OpenDocument template: the package of the plain format with the mimetype of the template. */
async function withOpenDocumentMimetype(plain: 'odt' | 'odp' | 'ods', mimetype: string): Promise<Buffer> {
  const zip = await JSZip.loadAsync(await requireDerived(plain));
  zip.file('mimetype', mimetype, { compression: 'STORE' });
  return zip.generateAsync({ type: 'nodebuffer' });
}

async function requireDerived(format: string): Promise<Buffer> {
  const derived = await deriveProbeInput(format);
  if (!derived) throw new Error(`no probe input could be derived for .${format}`);
  return derived;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs = PROBE_TIMEOUT_MS): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('probe timed out')), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const derivedCache = new Map<string, Buffer | null>();

async function deriveProbeInput(source: string): Promise<Buffer | null> {
  if (derivedCache.has(source)) return derivedCache.get(source)!;
  let derived: Buffer | null = null;
  for (const seed of DERIVATION_SEEDS) {
    if (seed.format === source || !FORMAT_REGISTRY[seed.format]?.targetFormats.includes(source)) continue;
    try {
      const result = await withTimeout(convertFile(seed.buffer, seed.format, source, {}, `probe.${seed.format}`));
      if (Buffer.isBuffer(result.buffer) && result.buffer.length > 0) {
        derived = result.buffer;
        break;
      }
    } catch {
      // Try the next seed; a seed that cannot produce this format is not evidence either way.
    }
  }
  derivedCache.set(source, derived);
  return derived;
}

async function probeInputs(source: string): Promise<Buffer[]> {
  const inputs: Buffer[] = [...(FIXTURES.get(source) ?? [])];
  const extra = EXTRA_PROBES[source];
  if (extra) {
    // A builder that needs a missing native tool leaves the pair to the remaining inputs.
    const built = await Promise.resolve()
      .then(extra)
      .catch(() => null);
    if (built) inputs.push(built);
  }
  const derived = await deriveProbeInput(source);
  if (derived) inputs.push(derived);
  const category = FORMAT_REGISTRY[source].category;
  if (category === 'image') inputs.push(PNG_SEED);
  // Vector and CAD readers without a native decoder accept embedded SVG or ASCII DXF entities.
  if (VECTOR_PROBE_CATEGORIES.has(category)) inputs.push(SVG_TEXT, DXF_SEED);
  inputs.push(PLAIN_TEXT);
  return inputs;
}

/**
 * Pairs with no in-process path that the dispatcher must route to a native engine: LibreOffice
 * for Office-to-Office targets, LibreOffice (or the PostScript interpreter) chained with Poppler for
 * page targets (pdftoppm images, the image encoders, pdftops, pdftocairo SVG and DXF), Poppler
 * pdftoppm for PDF pages to raster images, Poppler pdftocairo for pdf->svg, and GhostXPS chained with Poppler for
 * XPS documents. The Palm, Kindle, Sony and Open eBook targets (MOBI, AZW3, PDB, LRF, OEB) are written by calibre's
 * `ebook-convert` for every source that offers them. Authored by hand from the native tools' capabilities.
 */
const NATIVE_ENGINE_PAIRS: Readonly<Record<string, readonly string[]>> = {
  ai: ['dxf', 'emf', 'svg', 'wmf'],
  csv: ['jpg', 'png', 'xls'],
  dwf: ['cgm', 'wmf'],
  dwfx: ['cgm', 'wmf'],
  dwg: ['cgm', 'wmf'],
  dgn: ['cgm', 'wmf'],
  dws: ['cgm', 'wmf'],
  dwt: ['cgm', 'wmf'],
  dxf: ['cgm', 'wmf'],
  azw: ['azw3', 'lrf', 'mobi', 'oeb', 'pdb'],
  azw3: ['lrf', 'mobi', 'oeb', 'pdb'],
  cbr: ['azw3', 'lrf', 'mobi', 'oeb', 'pdb'],
  cbz: ['azw3', 'lrf', 'mobi', 'oeb', 'pdb'],
  epub: ['azw3', 'lrf', 'mobi', 'oeb', 'pdb'],
  fb2: ['azw3', 'lrf', 'mobi', 'oeb', 'pdb'],
  prc: ['azw3', 'lrf', 'mobi', 'oeb', 'pdb'],
  azw4: ['azw3', 'lrf', 'mobi', 'oeb', 'pdb'],
  cbc: ['azw3', 'lrf', 'mobi', 'oeb', 'pdb'],
  // calibre reads these books (no other engine does) and writes every target of the table of the e-book formats.
  chm: ['azw3', 'epub', 'lrf', 'mobi', 'oeb', 'pdb', 'pdf', 'rtf', 'txt'],
  lit: ['azw3', 'epub', 'lrf', 'mobi', 'oeb', 'pdb', 'pdf', 'rtf', 'txt'],
  tcr: ['azw3', 'epub', 'lrf', 'mobi', 'oeb', 'pdb', 'pdf', 'rtf', 'txt'],
  snb: ['azw3', 'epub', 'lrf', 'mobi', 'oeb', 'pdb', 'pdf', 'rtf', 'txt'],
  doc: ['jpg', 'png', 'rtf'],
  docm: ['doc', 'jpg', 'png', 'rtf'],
  docx: ['azw3', 'doc', 'jpg', 'lrf', 'mobi', 'oeb', 'pdb', 'png', 'rtf'],
  dot: ['doc'],
  dotx: ['doc', 'jpg', 'png', 'rtf'],
  eps: ['avif', 'bmp', 'dxf', 'emf', 'eps', 'gif', 'ico', 'jpg', 'odd', 'pdf', 'png', 'ps', 'psd', 'svg', 'tiff', 'webp', 'wmf'],
  htm: ['azw3', 'doc', 'jpg', 'lrf', 'mobi', 'oeb', 'pdb', 'png', 'rtf'],
  html: ['azw3', 'doc', 'jpg', 'lrf', 'mobi', 'oeb', 'pdb', 'png', 'rtf', 'tex'],
  htmlz: ['azw3', 'lrf', 'mobi', 'oeb', 'pdb'],
  json: ['xls'],
  jsonl: ['xls'],
  key: ['html', 'jpg', 'pdf', 'png', 'ppt', 'pptx'],
  lrf: ['azw3', 'mobi', 'oeb', 'pdb'],
  md: ['doc', 'jpg', 'png', 'rst', 'rtf', 'tex'],
  markdown: ['doc', 'jpg', 'png', 'rst', 'rtf', 'tex'],
  mobi: ['azw3', 'lrf', 'oeb', 'pdb'],
  ndjson: ['xls'],
  djv: ['avif', 'bmp', 'eps', 'gif', 'ico', 'jpg', 'pdf', 'png', 'ps', 'psd', 'svg', 'tiff', 'webp'],
  djvu: ['avif', 'bmp', 'eps', 'gif', 'ico', 'jpg', 'pdf', 'png', 'ps', 'psd', 'svg', 'tiff', 'webp'],
  odd: ['avif', 'bmp', 'eps', 'gif', 'ico', 'jpg', 'odd', 'pdf', 'png', 'ps', 'psd', 'tiff', 'webp'],
  odg: ['bmp', 'jpg', 'pdf', 'png'],
  odp: ['eps', 'jpg', 'md', 'png', 'ppt'],
  ods: ['jpg', 'png', 'xls'],
  odt: ['azw3', 'doc', 'jpg', 'lrf', 'mobi', 'oeb', 'pdb', 'png', 'rtf'],
  oeb: ['mobi'],
  oxps: ['avif', 'bmp', 'eps', 'gif', 'ico', 'jpg', 'pdf', 'png', 'ps', 'psd', 'svg', 'tiff', 'webp'],
  parquet: ['xls'],
  pdb: ['azw3', 'lrf', 'mobi', 'oeb'],
  pdf: ['avif', 'azw3', 'bmp', 'doc', 'dxf', 'eps', 'emf', 'gif', 'ico', 'jpg', 'lrf', 'mobi', 'odd', 'oeb', 'pdb', 'png', 'ppt', 'ps', 'psd', 'svg', 'tiff', 'webp', 'wmf', 'xls'],
  pml: ['azw3', 'lrf', 'mobi', 'oeb', 'pdb'],
  pot: ['ppt'],
  potx: ['emf', 'jpg', 'odp', 'png', 'ppt'],
  pps: ['eps', 'md', 'ppt'],
  ppsx: ['eps', 'jpg', 'md', 'png', 'ppt'],
  ppt: ['emf', 'eps', 'jpg', 'md', 'odp', 'png'],
  pptm: ['emf', 'eps', 'jpg', 'md', 'png', 'ppt'],
  ps: ['avif', 'bmp', 'dxf', 'emf', 'eps', 'gif', 'ico', 'jpg', 'odd', 'pdf', 'png', 'ps', 'psd', 'svg', 'tiff', 'webp', 'wmf'],
  pptx: ['emf', 'eps', 'jpg', 'md', 'png', 'ppt'],
  rb: ['azw3', 'lrf', 'mobi', 'oeb', 'pdb'],
  rst: ['rtf'],
  rtf: ['azw3', 'doc', 'jpg', 'lrf', 'mobi', 'oeb', 'pdb', 'png'],
  tsv: ['xls'],
  txt: ['azw3', 'doc', 'jpg', 'lrf', 'mobi', 'oeb', 'pdb', 'png', 'rtf', 'tex'],
  txtz: ['azw3', 'lrf', 'mobi', 'oeb', 'pdb'],
  xls: ['jpg', 'png'],
  xlsm: ['jpg', 'png', 'xls'],
  xlsx: ['jpg', 'png', 'xls'],
  xml: ['xls'],
  xps: ['avif', 'bmp', 'eps', 'gif', 'ico', 'jpg', 'odd', 'pdf', 'png', 'ps', 'psd', 'svg', 'tiff', 'webp'],
  yaml: ['xls'],
  yml: ['xls'],
  // Subtitles: FFmpeg reads SubRip, WebVTT, ASS, SSA and MicroDVD and writes SubRip, WebVTT and ASS (policy entry 188).
  srt: ['ass', 'vtt'],
  vtt: ['ass', 'srt'],
  ass: ['srt', 'vtt'],
  ssa: ['srt', 'vtt'],
  sub: ['ass', 'srt', 'vtt'],
};

/**
 * Sources only the office suite imports (Works, WordPerfect, OpenOffice.org 1.x, Numbers, Publisher, the Sony and Palm
 * e-books) have no in-process reader, so every pair but the ZIP wrapper is the office suite's. Their conversions
 * are proven on real files by tests/office-suite-real-samples.test.ts and the missing-engine answer by
 * tests/office-suite-typed-failures.test.ts.
 */
function isOfficeSuiteOnlyPair(source: string, target: string): boolean {
  return isOfficeSuiteOnlySource(source) && target !== 'zip';
}

function isNativeEnginePair(source: string, target: string): boolean {
  // A template or slide show is converted as the format it is a layout of (pps as ppt), unless the pair is listed under its own name (pps to ppt).
  const listed = [source, officeReadingFormat(source)].some((key) => NATIVE_ENGINE_PAIRS[key]?.includes(target));
  return listed || isOfficeSuiteOnlyPair(source, target);
}

type PairOutcome = 'routed' | 'unrouted' | 'inconclusive' | 'native';

async function probePair(source: string, target: string): Promise<{ outcome: PairOutcome; detail: string }> {
  if (isNativeEnginePair(source, target)) {
    return { outcome: 'native', detail: 'proven by the native-engine pair suite' };
  }
  if (isMediaTranscoderMisroute(source, target)) {
    return { outcome: 'unrouted', detail: 'non-media source routed to the media transcoder' };
  }
  let lastError = '';
  const attempts = (await probeInputs(source)).map((input) => ({ input, options: {} as Record<string, unknown> }));
  const rawSample = RAW_SAMPLES.get(source);
  if (rawSample) attempts.push({ input: rawSample, options: rawSampleOptions(source) });
  for (const { input, options } of attempts) {
    try {
      // Camera RAW goes through the dispatcher so the native sensor decode is what resolves the pair.
      const run = RAW_SAMPLES.has(source) && input === rawSample
        ? dispatchConversion(input, source, target, options, `probe.${source}`)
        : convertFile(input, source, target, options, `probe.${source}`);
      await withTimeout(run, RAW_SAMPLES.has(source) ? RAW_PROBE_TIMEOUT_MS : PROBE_TIMEOUT_MS);
      return { outcome: 'routed', detail: '' };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (isRoutingError(err)) return { outcome: 'unrouted', detail: message };
      lastError = message;
      // An archive that only the native 7-Zip engine reads is left to it by the in-process engine; the dispatcher
      // hands it over, and the real archives of tests/fixtures/archive-sources are what resolve the pair.
      if (err instanceof EngineUnavailableError && SEVEN_ZIP_ENGINE_MESSAGE.test(message)) {
        try {
          await withTimeout(dispatchConversion(input, source, target, options, `probe.${source}`), PROBE_TIMEOUT_MS);
          return { outcome: 'routed', detail: '' };
        } catch (dispatched) {
          const dispatchedMessage = dispatched instanceof Error ? dispatched.message : String(dispatched);
          if (isRoutingError(dispatched)) return { outcome: 'unrouted', detail: dispatchedMessage };
          lastError = dispatchedMessage;
        }
      }
    }
  }
  return { outcome: 'inconclusive', detail: lastError };
}

/** Every advertised pair the predicate selects, across all parts. */
function allPairsFor(predicate: (category: string, target: string) => boolean): [string, string][] {
  const pairs: [string, string][] = [];
  for (const [source, def] of Object.entries(FORMAT_REGISTRY)) {
    for (const target of def.targetFormats) {
      if (predicate(def.category, target)) pairs.push([source, target]);
    }
  }
  return pairs;
}

/** The selected pairs that belong to this part. */
function pairsFor(predicate: (category: string, target: string) => boolean): [string, string][] {
  return allPairsFor(predicate).filter(([source, target]) => inPart(`${source}->${target}`));
}

const probeCache = new Map<string, Promise<{ outcome: PairOutcome; detail: string }>>();

function probePairCached(source: string, target: string): Promise<{ outcome: PairOutcome; detail: string }> {
  const key = `${source}->${target}`;
  let pending = probeCache.get(key);
  if (!pending) {
    const started = performance.now();
    pending = probePair(source, target).finally(() => recordCost(key, performance.now() - started));
    probeCache.set(key, pending);
  }
  return pending;
}

/**
 * Probes run this many at a time. Each probe mostly waits on an engine process, so a few in flight keep
 * the CPUs busy without starving any probe of its timeout.
 */
const PROBE_CONCURRENCY = Math.max(1, Math.min(os.availableParallelism(), MAX_PROBE_CONCURRENCY));

/** Probes every pair with bounded concurrency; outcomes come back in the order of `pairs`. */
async function probeAll(pairs: [string, string][]): Promise<{ outcome: PairOutcome; detail: string }[]> {
  const outcomes: { outcome: PairOutcome; detail: string }[] = new Array(pairs.length);
  let next = 0;
  const lane = async (): Promise<void> => {
    for (let index = next++; index < pairs.length; index = next++) {
      const [source, target] = pairs[index];
      outcomes[index] = await probePairCached(source, target);
    }
  };
  await Promise.all(Array.from({ length: Math.min(PROBE_CONCURRENCY, pairs.length) }, lane));
  return outcomes;
}

async function findUnroutedPairs(pairs: [string, string][]): Promise<string[]> {
  const outcomes = await probeAll(pairs);
  return pairs.flatMap(([source, target], index) =>
    outcomes[index].outcome === 'unrouted' ? [`${source} -> ${target}: ${outcomes[index].detail}`] : []
  );
}

async function findInconclusivePairs(pairs: [string, string][]): Promise<string[]> {
  const outcomes = await probeAll(pairs);
  return pairs
    .filter((_, index) => outcomes[index].outcome === 'inconclusive')
    .map(([source, target]) => `${source}->${target}`)
    .sort((a, b) => a.localeCompare(b));
}

/** Media pairs that reach FFmpeg are opt-in; every other advertised pair is always probed. */
function isTranscoderPair(category: string, target: string): boolean {
  return MEDIA_CATEGORIES.has(category) && FORMAT_REGISTRY[target].category !== 'archive';
}

// The list holds the pairs of archive sources that no engine reads; it is empty
// now that every registered archive source has a reader.
// the registry advertises them, the converter refuses them with a typed error instead of wrapping the file, and no tool of
// the CI image can write a sample to prove a route. The ALZ and RZ readers, the reader of DWF (entry 524) and the one of Sketch and sK1 (entry 523) removed the pairs of
// their sources from the list; a source with no reader would be listed again, refused with its typed reason.
const INCONCLUSIVE_ALLOWLIST: readonly string[] = JSON.parse(
  readFileSync(path.resolve(__dirname, 'registry-engine-conformance.inconclusive.json'), 'utf-8')
);

function hasBinary(name: string): boolean {
  try {
    execFileSync(name, ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const HAS_FFMPEG = hasBinary('ffmpeg');

function onPath(name: string): boolean {
  try {
    execFileSync('which', [name], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const TESSDATA_DIRS = [
  ...(process.env.TESSDATA_PREFIX ? [process.env.TESSDATA_PREFIX] : []),
  process.cwd(),
  '/usr/share/tesseract-ocr/5/tessdata',
  '/usr/share/tesseract-ocr/4.00/tessdata',
  '/usr/share/tessdata',
];
const HAS_OCR_DATA = TESSDATA_DIRS.some(
  (dir) => existsSync(path.join(dir, 'eng.traineddata')) || existsSync(path.join(dir, 'eng.traineddata.gz'))
);
/** Whether a pair is decidable depends on the native tools, so the ratchet needs the CI toolchain. */
const HAS_CI_TOOLCHAIN =
  HAS_FFMPEG && HAS_OCR_DATA && ['7z', 'soffice', 'pdftoppm', 'tesseract', 'dcraw_emu'].every(onPath);
/** CI has the whole toolchain: under ORACLE_STRICT_MODE=1 a missing tool fails the run instead of skipping the ratchet. */
const SKIP_WITHOUT_CI_TOOLCHAIN = skipUnless('the CI toolchain (ffmpeg, 7z, soffice, pdftoppm, tesseract, dcraw_emu, eng.traineddata)', HAS_CI_TOOLCHAIN);
const RUN_MEDIA_TRANSCODER_PAIRS = process.env.REGISTRY_CONFORMANCE_MEDIA === '1';

const SHORT_CLIP_SECONDS = 0.5;
const MESSAGE_TAIL_CHARS = 400;
const FFMPEG_SAMPLE_TIMEOUT_MS = 30_000;
/**
 * ffprobe codec name and ffmpeg encoder that every encodable audio target must produce. Authored by
 * hand from the container specifications; not read from the engine.
 */
const AUDIO_TARGET_CODECS: Readonly<Record<string, { codec: string; encoder: string }>> = {
  mp3: { codec: 'mp3', encoder: 'libmp3lame' },
  aac: { codec: 'aac', encoder: 'aac' },
  m4a: { codec: 'aac', encoder: 'aac' },
  m4b: { codec: 'aac', encoder: 'aac' },
  ogg: { codec: 'vorbis', encoder: 'libvorbis' },
  oga: { codec: 'vorbis', encoder: 'libvorbis' },
  opus: { codec: 'opus', encoder: 'libopus' },
  weba: { codec: 'opus', encoder: 'libopus' },
  wma: { codec: 'wmav2', encoder: 'wmav2' },
  ac3: { codec: 'ac3', encoder: 'ac3' },
  amr: { codec: 'amr_nb', encoder: 'libopencore_amrnb' },
  flac: { codec: 'flac', encoder: 'flac' },
  alac: { codec: 'alac', encoder: 'alac' },
  wav: { codec: 'pcm_s16le', encoder: 'pcm_s16le' },
  aiff: { codec: 'pcm_s16be', encoder: 'pcm_s16be' },
  aif: { codec: 'pcm_s16be', encoder: 'pcm_s16be' },
  au: { codec: 'pcm_s16be', encoder: 'pcm_s16be' },
  aifc: { codec: 'pcm_s16le', encoder: 'pcm_s16le' },
  caf: { codec: 'pcm_s16le', encoder: 'pcm_s16le' },
  voc: { codec: 'pcm_s16le', encoder: 'pcm_s16le' },
};
/** FFmpeg has a decoder but no encoder or muxer for these advertised audio targets. */
const UNENCODABLE_AUDIO_TARGET_IDS: ReadonlySet<string> = new Set(['dss']);
/**
 * Sources ffmpeg cannot write a 0.5 s clip for (no muxer or encoder, or a build without libopencore
 * for AMR); a source outside this list that fails to build is a failure, so it may only shrink.
 */
const AUDIO_SOURCES_FFMPEG_CANNOT_MUX: ReadonlySet<string> = new Set([
  'amr', 'ape', 'cavs', 'dss', 'dts', 'dv', 'mid', 'midi', 'mpc', 'rm', 'rmvb',
]);

/** Muxer and codec arguments for sources whose extension alone does not give ffmpeg a writable container. */
const SAMPLE_ARGS_BY_SOURCE: Readonly<Record<string, readonly string[]>> = {
  weba: ['-f', 'webm'],
  alac: ['-f', 'ipod', '-c:a', 'alac'],
  '3gp': ['-f', '3gp', '-c:v', 'mpeg4', '-c:a', 'aac'],
  '3g2': ['-f', '3g2', '-c:v', 'mpeg4', '-c:a', 'aac'],
  '3gpp': ['-f', '3gp', '-c:v', 'mpeg4', '-c:a', 'aac'],
  swf: ['-f', 'swf', '-c:a', 'libmp3lame', '-ar', '44100'],
  mod: ['-f', 'mpeg'],
  dvr: ['-f', 'mpeg'],
  mpe: ['-f', 'mpeg'],
  qt: ['-f', 'mov'],
  wave: ['-f', 'wav'],
};

let cachedEncoderNames: Set<string> | null = null;

/** Encoder names reported by `ffmpeg -encoders`, parsed here rather than by the engine's probe. */
function ffmpegEncoderNames(): Set<string> {
  if (cachedEncoderNames === null) {
    const listing = execFileSync('ffmpeg', ['-hide_banner', '-encoders'], { timeout: FFMPEG_SAMPLE_TIMEOUT_MS }).toString('utf-8');
    cachedEncoderNames = new Set<string>();
    for (const line of listing.split('\n')) {
      const match = /^\s*[VAS][A-Za-z.]{5}\s+(\S+)/.exec(line);
      if (match) cachedEncoderNames.add(match[1]);
    }
  }
  return cachedEncoderNames;
}

/** `type:codec` of every stream in a file, in stream order. */
function probeStreamKinds(file: string): string[] {
  const out = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name', '-of', 'csv=p=0', file], {
    timeout: FFMPEG_SAMPLE_TIMEOUT_MS,
  }).toString('utf-8');
  return out
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => {
      const [codecName, codecType] = line.split(',');
      return `${codecType}:${codecName}`;
    });
}

/**
 * A 0.5 s sine tone (plus a test pattern for video formats) in the source's own container, or null
 * when ffmpeg cannot write that container with an audio stream.
 */
function buildShortMediaSample(dir: string, source: string): Buffer | null {
  const file = path.join(dir, `sample.${source}`);
  const sources = ['-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=48000:duration=${SHORT_CLIP_SECONDS}`];
  const video = FORMAT_REGISTRY[source].category === 'video';
  const pattern = ['-f', 'lavfi', '-i', `testsrc2=size=160x120:rate=25:duration=${SHORT_CLIP_SECONDS}`];
  try {
    execFileSync('ffmpeg', ['-v', 'error', '-y', ...(video ? pattern : []), ...sources, '-shortest', ...(SAMPLE_ARGS_BY_SOURCE[source] ?? []), file], {
      stdio: 'ignore',
      timeout: FFMPEG_SAMPLE_TIMEOUT_MS,
    });
    if (!probeStreamKinds(file).some((kind) => kind.startsWith('audio:'))) return null;
    return readFileSync(file);
  } catch {
    return null;
  }
}

// skip-ok: part selection: the sharded run executes each of these once, in part 1.
describe.runIf(IS_FIRST_PART)('routing-error classifier', () => {
  /** The first call of each entry point loads the readers it dispatches to: 0.9 s on a fast core, which a loaded shard stretches past the 5 s default of a test. */
  const COLD_START_TIMEOUT_MS = 60_000;
  beforeAll(async () => {
    await convertOffice(PLAIN_TEXT, 'pages', 'doc', {}, 'probe.pages').catch(() => undefined);
    await convertDocument(FIXTURES.get('pdf')![0], 'pdf', 'svg', {}, 'probe.pdf').catch(() => undefined);
    await convertFile(PLAIN_TEXT, 'pdf', 'txt', {}, 'probe.pdf').catch(() => undefined);
  }, COLD_START_TIMEOUT_MS);

  it('recognizes engine routing rejections and ignores input errors', async () => {
    const routing = await convertOffice(PLAIN_TEXT, 'pages', 'doc', {}, 'probe.pages').catch((e: unknown) => e);
    expect((routing as Error).message).toMatch(/^Unsupported office conversion from pages to doc$/);
    expect(isRoutingError(routing)).toBe(true);

    const pdfSeed = FIXTURES.get('pdf')![0];
    const encoder = await convertDocument(pdfSeed, 'pdf', 'svg', {}, 'probe.pdf').catch((e: unknown) => e);
    expect(encoder).toBeInstanceOf(UnsupportedTargetError);
    expect(isRoutingError(encoder)).toBe(true);

    const parse = await convertFile(PLAIN_TEXT, 'pdf', 'txt', {}, 'probe.pdf').catch((e: unknown) => e);
    expect((parse as Error).message).toMatch(/missing %PDF- header/);
    expect(isRoutingError(parse)).toBe(false);
  });

  it('flags non-media sources that the dispatcher would send to the media transcoder', () => {
    expect(isMediaTranscoderMisroute('pptx', 'swf')).toBe(true);
    expect(isMediaTranscoderMisroute('gif', 'mp3')).toBe(true);
    expect(isMediaTranscoderMisroute('gif', 'webm')).toBe(false);
    expect(isMediaTranscoderMisroute('mp4', 'mp3')).toBe(false);
    expect(isMediaTranscoderMisroute('mp3', 'zip')).toBe(false);
  });

  it('rejects pairs the registry does not advertise before any engine runs', async () => {
    await expect(convertFile(PLAIN_TEXT, 'txt', 'dwg', {}, 'probe.txt')).rejects.toThrow(
      /^Cannot convert from .+ \(\.txt\) to target format \.dwg\. Available targets: /
    );
  });
});

// skip-ok: part selection: the sharded run executes each of these once, in part 1.
describe.runIf(IS_FIRST_PART)('withdrawn pairs stay withdrawn', () => {
  // Recorded list of pairs whose dispatch ended in an engine routing error when this gate was
  // introduced. Kept separately from the live probe so a
  // re-advertised pair fails here even if its probe input stops reaching the routing step.
  // Pairs that the dispatcher routes to a native engine moved to NATIVE_ENGINE_PAIRS.
  const WITHDRAWN: Readonly<Record<string, readonly string[]>> = {
    azw3: ['docx'],
    cb7: ['cbz'],
    cbr: ['cbz'],
    cbt: ['cbz'],
    cbz: ['cbr'],
    chm: ['html'],
    dbf: ['json', 'tsv'],
    dds: ['tga'],
    dif: ['json', 'tsv'],
    djvu: ['docx'],
    dmg: ['iso'],
    docx: ['hwp', 'hwpx', 'pages', 'xps'],
    dps: ['swf'],
    fods: ['json'],
    gif: ['aac', 'aiff', 'flac', 'm4a', 'mp3', 'wav', 'wma'],
    ibooks: ['epub', 'pdf', 'txt'],
    key: ['doc', 'xls'],
    mobi: ['docx'],
    msg: ['eml'],
    numbers: ['doc', 'ppt', 'tsv'],
    odp: ['swf'],
    odt: ['hwp', 'hwpx', 'xps'],
    oxps: ['docx', 'odd'],
    pages: ['html', 'ppt', 'xls'],
    pot: ['xps'],
    potx: ['xps'],
    pps: ['swf'],
    ppsx: ['swf'],
    ppt: ['swf', 'xps'],
    pptm: ['swf', 'xps'],
    pptx: ['key', 'swf', 'xps'],
    prn: ['tsv'],
    qpw: ['tsv'],
    slk: ['tsv'],
    sxd: ['odp', 'pptx'],
    webp: ['aac', 'aiff', 'flac', 'm4a', 'mp3', 'wav', 'wma'],
    wk1: ['tsv'],
    wks: ['tsv'],
    xls: ['xps'],
    xlsm: ['json'],
    xlsx: ['numbers', 'xps'],
    xps: ['docx'],
    yaml: ['xml'],
    yml: ['xml'],
  };

  it.each(Object.entries(WITHDRAWN))('%s advertises none of its withdrawn targets', (source, targets) => {
    const advertised = FORMAT_REGISTRY[source].targetFormats;
    expect(targets.filter((target) => advertised.includes(target))).toEqual([]);
  });
});

describe('every advertised registry pair has an engine path', () => {
  const categories = [...new Set(Object.values(FORMAT_REGISTRY).map((def) => def.category))].sort();

  for (const category of categories.filter((c) => !MEDIA_CATEGORIES.has(c))) {
    // Camera RAW sources decode real sensor data per pair, so each gets its own test below.
    it(`${category} sources`, async () => {
      const pairs = pairsFor((c) => c === category).filter(([source]) => !RAW_CHECKS_ENABLED || !RAW_SOURCE_SET.has(source));
      expect(await findUnroutedPairs(pairs)).toEqual([]);
    }, CATEGORY_TIMEOUT_MS);
  }

  // The probe still dispatches every pair through the real engine; only the grouping differs, so a
  // slow decode (3FR is 39 megapixels) cannot exhaust the timeout of the whole image category.
  it.skipIf(!RAW_CHECKS_ENABLED).each(RAW_SOURCES)(
    'camera RAW source %s',
    async (source) => {
      expect(await findUnroutedPairs(pairsFor(() => true).filter(([pairSource]) => pairSource === source))).toEqual([]);
    },
    RAW_SOURCE_TIMEOUT_MS
  );

  // skip-ok: part selection: the sharded run executes each of these once, in part 1.
  it.runIf(IS_FIRST_PART)('converts every toml pair, as source or target, through a real engine run', async () => {
    const tomlPairs = allPairsFor(() => true).filter(([source, target]) => source === 'toml' || target === 'toml');
    expect(tomlPairs.map(([source, target]) => `${source}->${target}`).sort()).toEqual([
      'json->toml',
      'toml->csv',
      'toml->json',
      'toml->txt',
      'toml->xml',
      'toml->yaml',
      'toml->zip',
      'yaml->toml',
      'yml->toml',
    ]);
    const notRouted: string[] = [];
    for (const [source, target] of tomlPairs) {
      const { outcome, detail } = await probePairCached(source, target);
      if (outcome !== 'routed') notRouted.push(`${source}->${target}: ${outcome} ${detail}`);
    }
    expect(notRouted).toEqual([]);
  }, CATEGORY_TIMEOUT_MS);

  it('audio and video sources routed outside the media transcoder', async () => {
    const isMediaToArchive = (c: string, target: string) => MEDIA_CATEGORIES.has(c) && FORMAT_REGISTRY[target].category === 'archive';
    expect(allPairsFor(isMediaToArchive)).toContainEqual(['mp3', 'zip']);
    const mediaPairs = pairsFor(isMediaToArchive);
    expect(await findUnroutedPairs(mediaPairs)).toEqual([]);
  }, CATEGORY_TIMEOUT_MS);

  // The media transcoder hands every non-archive target to FFmpeg without a routing table, so
  // these pairs carry no routing signal and cost one FFmpeg spawn each. Opt in explicitly.
  // skip-ok: opt-in selection: the transcoder pairs run in nightly.yml with REGISTRY_CONFORMANCE_MEDIA=1; strict mode fails if ffmpeg is missing when opted in.
  it.skipIf(!RUN_MEDIA_TRANSCODER_PAIRS || (!HAS_FFMPEG && !STRICT_MODE))(
    'audio and video sources routed through the media transcoder (REGISTRY_CONFORMANCE_MEDIA=1, needs ffmpeg)',
    async () => {
      if (!HAS_FFMPEG) throw new Error('ORACLE_STRICT_MODE=1 requires ffmpeg for the media transcoder conformance pairs');
      const transcoderPairs = pairsFor(isTranscoderPair);
      expect(transcoderPairs.length).toBeGreaterThan(0);
      expect(await findUnroutedPairs(transcoderPairs)).toEqual([]);
    },
    CATEGORY_TIMEOUT_MS
  );

  // Audio targets are checked by default: each pair converts a 0.5 s clip in the source's own
  // format and the output is read back with ffprobe, so a target that keeps the video stream or
  // encodes another codec fails here. Strict mode requires ffmpeg instead of skipping.
  it.skipIf(!HAS_FFMPEG && !STRICT_MODE)(
    'audio targets of audio and video sources write one stream in the target codec (needs ffmpeg)',
    async () => {
      if (!HAS_FFMPEG) throw new Error('ORACLE_STRICT_MODE=1 requires ffmpeg for the audio target conformance pairs');
      const workDir = mkdtempSync(path.join(os.tmpdir(), 'audio-target-conformance-'));
      try {
        // Split by target, not by pair: each target's coverage below is decided within one part.
        const pairs = allPairsFor((category, target) => MEDIA_CATEGORIES.has(category) && FORMAT_REGISTRY[target].category === 'audio').filter(
          ([, target]) => inPart(`audio-target:${target}`)
        );
        const samples = new Map<string, Buffer | null>();
        for (const [source] of pairs) {
          if (!samples.has(source)) samples.set(source, buildShortMediaSample(workDir, source));
        }
        const failures: string[] = [];
        const covered = new Set<string>();
        const checkPair = async (index: number, [source, target]: [string, string]): Promise<void> => {
          const sample = samples.get(source);
          const expected = AUDIO_TARGET_CODECS[target];
          if (!sample) return;
          const outcome = await convertFile(sample, source, target, {}, `probe.${source}`).then(
            (result) => ({ result }),
            (error: unknown) => ({ error })
          );
          if (!expected) {
            // Only a target FFmpeg cannot encode at all may lack an expectation, and it must be rejected.
            const rejected = 'error' in outcome && outcome.error instanceof ConversionFailedError;
            if (!UNENCODABLE_AUDIO_TARGET_IDS.has(target) || !rejected) failures.push(`${source} -> ${target}: no expectation for this target`);
            return;
          }
          if ('error' in outcome) {
            const message = outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
            const encoderMissing = !ffmpegEncoderNames().has(expected.encoder) && message.includes(`'${expected.encoder}' encoder`);
            if (!(outcome.error instanceof ConversionFailedError) || !encoderMissing) failures.push(`${source} -> ${target}: ${message.slice(-MESSAGE_TAIL_CHARS)}`);
            return;
          }
          const out = path.join(workDir, `out-${index}.${target}`);
          writeFileSync(out, outcome.result.buffer);
          const streams = probeStreamKinds(out);
          if (streams.join() !== `audio:${expected.codec}`) failures.push(`${source} -> ${target}: ${streams.join() || 'no streams'}`);
          else covered.add(target);
        };
        for (const [index, pair] of pairs.entries()) {
          const started = performance.now();
          await checkPair(index, pair);
          recordCost(`audio-target:${pair[1]}`, performance.now() - started);
        }
        expect(failures).toEqual([]);
        // Every encodable target is proven by at least one source, so a skipped source cannot hide a target.
        const advertised = new Set(pairs.map(([, target]) => target));
        const encodable = [...advertised].filter((target) => ffmpegEncoderNames().has(AUDIO_TARGET_CODECS[target]?.encoder));
        expect(encodable.filter((target) => !covered.has(target))).toEqual([]);
        const unbuilt = [...samples].filter(([, sample]) => !sample).map(([source]) => source).sort();
        expect(unbuilt.filter((source) => !AUDIO_SOURCES_FFMPEG_CANNOT_MUX.has(source))).toEqual([]);
      } finally {
        rmSync(workDir, { recursive: true, force: true });
      }
    },
    CATEGORY_TIMEOUT_MS
  );
});

describe('inconclusive pairs ratchet', () => {
  // Pairs whose every probe input is rejected before the engine's routing step. They are not
  // proven routable, so each one is listed explicitly; the list may only shrink.
  // skip-ok: part selection: the sharded run executes each of these once, in part 1.
  it.runIf(IS_FIRST_PART)('lists the allowlist sorted and without duplicates', () => {
    expect([...new Set(INCONCLUSIVE_ALLOWLIST)].sort()).toEqual(INCONCLUSIVE_ALLOWLIST);
  });

  it.skipIf(SKIP_WITHOUT_CI_TOOLCHAIN || !RAW_CHECKS_ENABLED)('allows no new inconclusive pair and keeps no pair that became decidable (needs CI toolchain and RAW samples)', async () => {
    const inconclusive = await findInconclusivePairs(pairsFor((c, t) => !isTranscoderPair(c, t)));
    const allowed = new Set(INCONCLUSIVE_ALLOWLIST);
    const current = new Set(inconclusive);
    expect(inconclusive.filter((pair) => !allowed.has(pair))).toEqual([]);
    expect(INCONCLUSIVE_ALLOWLIST.filter((pair) => inPart(pair) && !current.has(pair))).toEqual([]);
  }, RATCHET_TIMEOUT_MS);
});

describe('real camera RAW samples', () => {
  const RAW_TIMEOUT_MS = 300_000;
  const SDR_TARGETS = ['avif', 'bmp', 'eps', 'gif', 'ico', 'jpg', 'odd', 'png', 'ps', 'psd', 'tiff', 'webp'];
  const HDR_TARGETS = ['exr', 'ultrahdr'];
  const PACKAGING_TARGETS = ['pdf', 'zip'];
  /** Every target a RAW source advertises needs a validator below; a new target must add one. */
  const VALIDATED_TARGETS = new Set([...SDR_TARGETS, ...HDR_TARGETS, ...PACKAGING_TARGETS]);
  /** Every advertised pair is checked: the real sample must convert to a valid file. */
  const allRawPairs = RAW_SOURCES.flatMap((source) =>
    FORMAT_REGISTRY[source].targetFormats.map((target) => [source, target] as [string, string])
  );
  const rawPairs = allRawPairs.filter(([source, target]) => inPart(`${source}->${target}`));

  const MAX_PLAUSIBLE_SIDE = 20_000;
  const MAX_ICO_SIDE = 256;
  const ICO_DIR_ENTRY_BYTES = 16;
  const BMP_DIB_MIN_BYTES = 40;
  const PSD_HEIGHT_OFFSET = 14;
  const PSD_WIDTH_OFFSET = 18;
  const PSD_DEPTH_OFFSET = 22;
  const BYTE_DEPTH_8 = 8;
  /** A flat PSD from an 8-bit source is 8 bits per channel; one from a high-bit source (RAW, 16-bit PNG) keeps 16. */
  const PSD_CHANNEL_DEPTHS: readonly number[] = [BYTE_DEPTH_8, 16];
  const EXR_MAGIC = Buffer.from([0x76, 0x2f, 0x31, 0x01]);
  const EXR_FIRST_ATTRIBUTE_OFFSET = 8;
  const EXR_BOX2I_BYTES = 16;
  const ODD_MIMETYPE = 'application/vnd.oasis.opendocument.graphics-template';
  const SHARP_FORMATS: Readonly<Record<string, string>> = { jpg: 'jpeg', png: 'png', tiff: 'tiff', webp: 'webp', avif: 'heif', gif: 'gif', ultrahdr: 'jpeg' };
  const JPEG_START = Buffer.from([0xff, 0xd8, 0xff]);
  const PDF_MAGIC = '%PDF-';
  const ASPECT_TOLERANCE = 0.01;

  interface Dimensions {
    width: number;
    height: number;
  }

  function expectPlausible({ width, height }: Dimensions): void {
    expect(width).toBeGreaterThan(0);
    expect(height).toBeGreaterThan(0);
    expect(width).toBeLessThanOrEqual(MAX_PLAUSIBLE_SIDE);
    expect(height).toBeLessThanOrEqual(MAX_PLAUSIBLE_SIDE);
  }

  /** Reads the dataWindow box2i from the EXR header attribute list. */
  function exrDimensions(buffer: Buffer): Dimensions {
    let offset = EXR_FIRST_ATTRIBUTE_OFFSET;
    while (buffer[offset] !== 0) {
      const nameEnd = buffer.indexOf(0, offset);
      const typeEnd = buffer.indexOf(0, nameEnd + 1);
      const name = buffer.toString('latin1', offset, nameEnd);
      const size = buffer.readUInt32LE(typeEnd + 1);
      const valueStart = typeEnd + 5;
      if (name === 'dataWindow') {
        expect(size).toBe(EXR_BOX2I_BYTES);
        const [xMin, yMin, xMax, yMax] = [0, 4, 8, 12].map((delta) => buffer.readInt32LE(valueStart + delta));
        return { width: xMax - xMin + 1, height: yMax - yMin + 1 };
      }
      offset = valueStart + size;
    }
    throw new Error('EXR header has no dataWindow attribute');
  }

  async function decodedDimensions(buffer: Buffer, format: string): Promise<Dimensions> {
    const meta = await sharp(buffer).metadata();
    expect(meta.format).toBe(SHARP_FORMATS[format]);
    return { width: meta.width ?? 0, height: meta.height ?? 0 };
  }

  /** Output must carry real image content: a uniform raster would pass every header check. */
  async function expectNonUniform(buffer: Buffer): Promise<void> {
    const { channels } = await sharp(buffer).stats();
    expect(Math.max(...channels.map((c) => c.stdev))).toBeGreaterThan(0);
  }

  const RAW_IDENTIFY = getOracleToolPath('raw-identify');
  const OUTPUT_SIZE_PATTERN = /Output size:\s+(\d+) x (\d+)/;
  const rawSamplePath = (source: string) => path.join(RAW_FIXTURE_DIR, '.cache', `${source}.${source}`);

  /** Frame size declared by the container of an in-process source, from the independent parsers. */
  function declaredFrameSize(source: string, bytes: Buffer): Dimensions {
    const info = source === 'x3f' ? readX3fContainer(bytes) : readPiFrame(bytes);
    return { width: info.declaredWidth, height: info.declaredHeight };
  }

  const referenceCache = new Map<string, Promise<Dimensions>>();
  /**
   * Expected size of the decoded image: the output size LibRaw's own identify tool reports; for the
   * in-process sources, the frame size the file's container declares (read by an independent parser);
   * without the tool, the size of the dispatcher's PNG, which the sharp decode of that PNG reports independently.
   */
  function referenceDimensions(source: string): Promise<Dimensions> {
    let pending = referenceCache.get(source);
    if (!pending) {
      pending = resolveReferenceDimensions(source);
      referenceCache.set(source, pending);
    }
    return pending;
  }

  async function resolveReferenceDimensions(source: string): Promise<Dimensions> {
    if (IN_PROCESS_RAW_SOURCES.has(source)) return declaredFrameSize(source, RAW_SAMPLES.get(source)!);
    if (HAS_NATIVE_RAW_ENGINE && RAW_IDENTIFY) {
      const match = OUTPUT_SIZE_PATTERN.exec(execFileSync(RAW_IDENTIFY, ['-v', rawSamplePath(source)], { encoding: 'utf-8' }));
      if (!match) throw new Error(`raw-identify reported no output size for ${source}`);
      return { width: Number(match[1]), height: Number(match[2]) };
    }
    const decoded = await dispatchConversion(RAW_SAMPLES.get(source)!, source, 'png', rawSampleOptions(source), `probe.${source}`);
    return decodedDimensions(decoded.buffer, 'png');
  }

  async function expectValidOutput(buffer: Buffer, target: string, reference: Dimensions, sourceBytes: Buffer): Promise<void> {
    expect(buffer.length).toBeGreaterThan(0);
    if (SHARP_FORMATS[target]) {
      const dims = await decodedDimensions(buffer, target);
      expectPlausible(dims);
      expect(dims).toEqual(reference);
      await expectNonUniform(buffer);
      if (target === 'ultrahdr') {
        // A gain-map JPEG: primary image plus a second embedded JPEG, announced by XMP and an MPF index.
        expect(buffer.toString('latin1')).toContain('hdrgm');
        expect(buffer.includes(Buffer.from('MPF\0', 'latin1'))).toBe(true);
        expect(buffer.indexOf(JPEG_START, JPEG_START.length)).toBeGreaterThan(0);
      }
      return;
    }
    if (target === 'bmp') {
      expect(buffer.subarray(0, 2).toString('latin1')).toBe('BM');
      expect(buffer.readUInt32LE(14)).toBeGreaterThanOrEqual(BMP_DIB_MIN_BYTES);
      const dims = { width: buffer.readInt32LE(18), height: Math.abs(buffer.readInt32LE(22)) };
      expectPlausible(dims);
      expect(dims).toEqual(reference);
      expect(buffer.length).toBeGreaterThanOrEqual(buffer.readUInt32LE(10) + dims.width * dims.height);
      return;
    }
    if (target === 'ico') {
      expect([buffer.readUInt16LE(0), buffer.readUInt16LE(2)]).toEqual([0, 1]);
      const count = buffer.readUInt16LE(4);
      expect(count).toBeGreaterThan(0);
      for (let index = 0; index < count; index += 1) {
        const entry = 6 + index * ICO_DIR_ENTRY_BYTES;
        // A zero width or height byte encodes 256 in the ICO directory.
        const entryWidth = buffer[entry] || MAX_ICO_SIDE;
        const entryHeight = buffer[entry + 1] || MAX_ICO_SIDE;
        const image = buffer.subarray(buffer.readUInt32LE(entry + 12), buffer.readUInt32LE(entry + 12) + buffer.readUInt32LE(entry + 8));
        expect(image.length).toBe(buffer.readUInt32LE(entry + 8));
        const embedded = await decodedDimensions(image, 'png');
        expect(embedded).toEqual({ width: entryWidth, height: entryHeight });
      }
      return;
    }
    if (target === 'psd') {
      expect(buffer.subarray(0, 4).toString('latin1')).toBe('8BPS');
      expect(buffer.readUInt16BE(4)).toBe(1);
      const dims = { width: buffer.readUInt32BE(PSD_WIDTH_OFFSET), height: buffer.readUInt32BE(PSD_HEIGHT_OFFSET) };
      expectPlausible(dims);
      expect(dims).toEqual(reference);
      expect(PSD_CHANNEL_DEPTHS).toContain(buffer.readUInt16BE(PSD_DEPTH_OFFSET));
      return;
    }
    if (target === 'eps' || target === 'ps') {
      const text = buffer.toString('latin1');
      expect(text.startsWith(target === 'eps' ? '%!PS-Adobe-3.0 EPSF-3.0' : '%!PS-Adobe-3.0')).toBe(true);
      const box = /^%%BoundingBox: 0 0 (\d+) (\d+)$/m.exec(text);
      expect(box).not.toBeNull();
      expect({ width: Number(box![1]), height: Number(box![2]) }).toEqual(reference);
      expect(text.trimEnd().endsWith('%%EOF')).toBe(true);
      return;
    }
    if (target === 'exr') {
      expect(buffer.subarray(0, EXR_MAGIC.length).equals(EXR_MAGIC)).toBe(true);
      const dims = exrDimensions(buffer);
      expectPlausible(dims);
      expect(dims).toEqual(reference);
      return;
    }
    if (target === 'pdf') {
      expect(buffer.subarray(0, PDF_MAGIC.length).toString('latin1')).toBe(PDF_MAGIC);
      const pdf = await PDFDocument.load(buffer);
      expect(pdf.getPageCount()).toBe(1);
      const { width, height } = pdf.getPage(0).getSize();
      expect(Math.abs(width / height - reference.width / reference.height)).toBeLessThan(ASPECT_TOLERANCE);
      return;
    }
    if (target === 'zip') {
      const zip = await JSZip.loadAsync(buffer);
      const entries = Object.values(zip.files).filter((entry) => !entry.dir);
      expect(entries).toHaveLength(1);
      expect((await entries[0].async('nodebuffer')).equals(sourceBytes)).toBe(true);
      return;
    }
    // odd: an OpenDocument graphics package whose page frame references the embedded picture.
    const zip = await JSZip.loadAsync(buffer);
    expect(await zip.file('mimetype')?.async('string')).toBe(ODD_MIMETYPE);
    const content = await zip.file('content.xml')!.async('string');
    const href = /<draw:frame[^>]*>\s*<draw:image[^>]*xlink:href="([^"]+)"/.exec(content);
    expect(href).not.toBeNull();
    const picture = await zip.file(href![1])!.async('nodebuffer');
    expect(await decodedDimensions(picture, 'png')).toEqual(reference);
    expect(await zip.file('META-INF/manifest.xml')!.async('string')).toContain(`manifest:full-path="${href![1]}"`);
  }

  // skip-ok: part selection: the sharded run executes each of these once, in part 1.
  it.runIf(IS_FIRST_PART && RAW_CHECKS_ENABLED)('has an intact sample for every RAW source', () => {
    if (RAW_SAMPLES_MISSING.length > 0) {
      throw new OracleToolMissingError(
        'raw-fixtures',
        `RAW samples missing for: ${RAW_SAMPLES_MISSING.join(', ')}. Run npm run fixtures:raw.`
      );
    }
    expect(RAW_MANIFEST.map((entry) => entry.format).sort()).toEqual(RAW_SOURCES);
    expect([...RAW_SAMPLES.keys()].sort()).toEqual(RAW_SOURCES);
  });

  // skip-ok: part selection: the sharded run executes each of these once, in part 1.
  it.runIf(IS_FIRST_PART && RAW_CHECKS_ENABLED)('has an intact sample for every RAW sensor variant', () => {
    expect(RAW_VARIANT_MANIFEST.length).toBeGreaterThanOrEqual(MIN_VARIANT_SAMPLES);
    expect(RAW_SAMPLES_MISSING).toEqual([]);
    expect([...RAW_VARIANT_SAMPLES.keys()].sort()).toEqual(RAW_VARIANT_MANIFEST.map((entry) => `${entry.format}-${entry.variant}`).sort());
  });

  // skip-ok: part selection: the sharded run executes each of these once, in part 1.
  it.runIf(IS_FIRST_PART)('has a validator for every target the RAW sources advertise', () => {
    expect(allRawPairs.filter(([, target]) => !VALIDATED_TARGETS.has(target))).toEqual([]);
  });

  it.skipIf(!RAW_CHECKS_ENABLED).each(rawPairs)(
    '%s -> %s converts the real sample to a valid file',
    async (source, target) => {
      if (!RAW_SAMPLES.has(source)) {
        throw new OracleToolMissingError('raw-fixtures', `RAW sample for ${source} is missing. Run npm run fixtures:raw.`);
      }
      const sample = RAW_SAMPLES.get(source)!;
      const result = await dispatchConversion(sample, source, target, rawSampleOptions(source), `probe.${source}`);
      if (IN_PROCESS_RAW_SOURCES.has(source) && target !== 'zip') {
        expect(result.engineUsed).toBe('in-process-raw');
      } else if (HAS_NATIVE_RAW_ENGINE && target !== 'zip') {
        expect(result.engineUsed).toBe('native-raw');
      }
      expectPlausible(await referenceDimensions(source));
      await expectValidOutput(result.buffer, target, await referenceDimensions(source), sample);
    },
    RAW_TIMEOUT_MS
  );

  const VARIANT_TIMEOUT_MS = 600_000;
  const MIN_VARIANT_SAMPLES = 5;
  /** Sigma SD14, Merrill, Quattro, sd Quattro and sd Quattro H generations, Raspberry Pi imx219 and imx477. */
  const variantPairs = RAW_VARIANT_MANIFEST.flatMap((entry) =>
    FORMAT_REGISTRY[entry.format].targetFormats.map((target) => [`${entry.format}-${entry.variant}`, target] as [string, string])
  ).filter(([name, target]) => inPart(`${name}->${target}`));

  it.skipIf(!RAW_CHECKS_ENABLED).each(variantPairs)(
    '%s -> %s converts the real sample to a valid file',
    async (name, target) => {
      const sample = RAW_VARIANT_SAMPLES.get(name);
      if (!sample) throw new OracleToolMissingError('raw-fixtures', `RAW sample ${name} is missing. Run npm run fixtures:raw.`);
      const source = name.split('-')[0];
      const result = await dispatchConversion(sample, source, target, {}, `probe.${source}`);
      if (target !== 'zip') expect(result.engineUsed).toBe('in-process-raw');
      const declared = source === 'x3f' ? readX3fContainer(sample) : readPiFrame(sample);
      const reference = { width: declared.declaredWidth, height: declared.declaredHeight };
      expectPlausible(reference);
      await expectValidOutput(result.buffer, target, reference, sample);
    },
    VARIANT_TIMEOUT_MS
  );
});

describe('native-engine pairs route through the dispatcher', () => {
  const NATIVE_TIMEOUT_MS = 120_000;
  const OFFICE_DOC_TEXT = 'deterministic regression fixture text';
  const OLE_SIGNATURE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
  const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const JPEG_SOI = Buffer.from([0xff, 0xd8, 0xff]);
  const OLE_SECTOR_BYTES = 512;
  const DARK_CHANNEL_MAX = 128;
  /** The CFB stream that holds the main body of a Word, PowerPoint or Excel binary file. */
  const OLE_BODY_STREAM: Readonly<Record<string, string>> = { doc: 'WordDocument', ppt: 'PowerPoint Document', xls: 'Workbook' };
  const ODF_MIMETYPE: Readonly<Record<string, string>> = {
    odp: 'application/vnd.oasis.opendocument.presentation',
    odg: 'application/vnd.oasis.opendocument.graphics',
    odd: 'application/vnd.oasis.opendocument.graphics-template',
  };
  /** Sources whose real input no installed tool can author (Keynote has no writer); their pairs prove only the missing-engine answer. */
  const NO_AUTHORABLE_INPUT = new Set(['key']);
  /** PostScript sources need ps2pdf (Ghostscript), which is not part of the CI image; their real renders run where it is installed. */
  const POSTSCRIPT_SOURCES = new Set(['eps', 'ps']);
  /** XPS sources are drawn by GhostXPS; their real renders are proven on real files by tests/xps-render.test.ts. */
  const XPS_SOURCES = new Set(['xps', 'oxps']);
  /** DjVu sources are drawn by ddjvu; their real renders are proven on real files by tests/djvu-render.test.ts. */
  const DJVU_SOURCES = new Set(['djvu', 'djv']);
  const PDF_MAGIC = Buffer.from('%PDF-', 'latin1');
  const IMAGE_TARGETS = new Set(['jpg', 'png']);
  /** Text and markup sources: their Word 97 and RTF files are the office suite's, and their page images are drawn by Poppler from their PDF. */
  const DOCUMENT_TEXT_SOURCES = new Set(['txt', 'md', 'markdown', 'html', 'htm', 'rst']);
  /** A CSV table's page images are likewise the pages of the PDF the in-process engine writes of it, drawn by Poppler. */
  const TABLE_PICTURE_SOURCE = 'csv';
  /**
   * A DXF or DWG drawing written as WMF or CGM from the page of the PDF the in-process engine writes of it (entries 466 and 468): Poppler draws
   * the page, after `dwg2dxf` for a DWG. tests/cad-wmf-real-samples.test.ts and tests/cad-cgm-real-samples.test.ts convert real drawings and read them back.
   */
  const DRAWING_SOURCES = new Set(['dxf', 'dwg', 'dgn', 'dwf', 'dwfx', 'dws', 'dwt']);
  /** Targets of a PDF that the office suite writes from the DOCX or PPTX the in-process converter writes of it. */
  const BRIDGED_PDF_TARGETS = new Set(['doc', 'ppt', 'xls']);
  /** Page targets beyond jpg and png: the encoded rasters, PostScript, EPS and DXF are written from the rendered PDF pages. */
  const ENCODED_PAGE_TARGETS = new Set(['avif', 'bmp', 'gif', 'ico', 'psd', 'tiff', 'webp']);
  /** EMF and WMF: Poppler draws each page as SVG, the in-process writer writes it, and the office suite writes a page that writer refuses (entry 454). */
  const METAFILE_TARGETS = new Set(['emf', 'wmf']);
  const PAGE_TARGETS = new Set([...IMAGE_TARGETS, ...ENCODED_PAGE_TARGETS, ...METAFILE_TARGETS, 'eps', 'ps', 'dxf', 'svg']);
  /** The signature each encoded raster starts with (BMP, ICO, PSD, GIF, TIFF both byte orders, RIFF/WEBP, ISO BMFF 'ftyp'). */
  const ENCODED_SIGNATURES: Readonly<Record<string, readonly Buffer[]>> = {
    bmp: [Buffer.from('BM', 'latin1')],
    ico: [Buffer.from([0, 0, 1, 0])],
    psd: [Buffer.from('8BPS', 'latin1')],
    gif: [Buffer.from('GIF8', 'latin1')],
    tiff: [Buffer.from('II*\0', 'latin1'), Buffer.from('MM\0*', 'latin1')],
    webp: [Buffer.from('RIFF', 'latin1')],
    avif: [],
  };
  const PDF_SOURCE = 'pdf';
  /** An Illustrator file saved with PDF compatibility is a PDF with private data: it takes the PDF path, so its probe is the seed PDF. */
  const PDF_SOURCES = new Set([PDF_SOURCE, 'ai']);
  const SVG_TARGET = 'svg';
  /** Resolution requested from the PDF rasterizer, and the PostScript points per inch of PDF page sizes. */
  const PDF_RASTER_DPI = 100;
  const POINTS_PER_INCH = 72;
  /** Mean absolute 8-bit difference allowed between two independent rasterizers of the same page. */
  const RENDERER_MEAN_DIFF_MAX = 12;

  const allNativePairs = Object.entries(NATIVE_ENGINE_PAIRS).flatMap(([source, targets]) =>
    targets.map((target) => [source, target] as [string, string])
  );
  const allPartPairs = allNativePairs.filter(([source, target]) => inPart(`${source}->${target}`));
  /** The pairs that end in a calibre target are proven by the missing-engine suite below and by tests/ebook-calibre-writers.test.ts, not by the LibreOffice and Poppler suites. */
  const pairs = allPartPairs.filter(([source, target]) => !isCalibreOnlyPair(source, target) && !isPandocPair(source, target) && !isSubtitleFormat(source));
  /** The subtitle pairs are FFmpeg's: the sandbox, the file checks and the independent read-back are proven by tests/subtitle-pairs.test.ts. */
  const subtitlePairs = allPartPairs.filter(([source]) => isSubtitleFormat(source));
  const authorable = ([source]: [string, string]) => !NO_AUTHORABLE_INPUT.has(source) && !POSTSCRIPT_SOURCES.has(source) && !XPS_SOURCES.has(source) && !DJVU_SOURCES.has(source) && !DRAWING_SOURCES.has(source);
  const MARKDOWN_TARGET = 'md';
  const officeToOffice = pairs.filter((pair) => pair[0] !== PDF_SOURCE && !PAGE_TARGETS.has(pair[1]) && pair[1] !== 'html' && pair[1] !== MARKDOWN_TARGET && authorable(pair));
  const officeToMarkdown = pairs.filter((pair) => pair[0] !== PDF_SOURCE && pair[1] === MARKDOWN_TARGET && authorable(pair));
  const officeToImage = pairs.filter((pair) => pair[0] !== PDF_SOURCE && IMAGE_TARGETS.has(pair[1]) && authorable(pair));
  const POSTSCRIPT_TARGETS = new Set(['eps', 'ps']);
  const officeToEncodedPage = pairs.filter((pair) => pair[0] !== PDF_SOURCE && ENCODED_PAGE_TARGETS.has(pair[1]) && authorable(pair));
  const officeToMetafilePage = pairs.filter((pair) => pair[0] !== PDF_SOURCE && METAFILE_TARGETS.has(pair[1]) && authorable(pair));
  const officeToPostscriptPage = pairs.filter((pair) => pair[0] !== PDF_SOURCE && POSTSCRIPT_TARGETS.has(pair[1]) && authorable(pair));
  const postscriptPairs = pairs.filter(([source]) => POSTSCRIPT_SOURCES.has(source));
  const pdfToSvg = pairs.filter(([source, target]) => PDF_SOURCES.has(source) && target === SVG_TARGET);
  const pdfToImage = pairs.filter(([source, target]) => source === PDF_SOURCE && (IMAGE_TARGETS.has(target) || target === 'tiff'));
  const pdfToPageFormat = pairs.filter(([source, target]) => PDF_SOURCES.has(source) && (ENCODED_PAGE_TARGETS.has(target) || METAFILE_TARGETS.has(target) || POSTSCRIPT_TARGETS.has(target) || target === 'dxf' || target === 'odd') && target !== 'tiff');
  const pdfToBridgedOffice = pairs.filter(([source, target]) => source === PDF_SOURCE && target === 'doc');

  /** Native engine (and the environment variable that points to it) that converts a pair. */
  function engineOf(source: string, target: string): { envVar: string; engineName: string } {
    if (isCalibreOnlyPair(source, target)) return { envVar: 'EBOOK_CONVERT_PATH', engineName: 'ebook-convert' };
    if (isPandocPair(source, target)) return { envVar: 'PANDOC_PATH', engineName: 'pandoc' };
    if (isSubtitleFormat(source)) return { envVar: 'FFMPEG_PATH', engineName: 'ffmpeg' };
    if (POSTSCRIPT_SOURCES.has(source)) return { envVar: 'PS2PDF_PATH', engineName: 'ps2pdf' };
    if (XPS_SOURCES.has(source)) return { envVar: 'GXPS_PATH', engineName: 'gxps' };
    if (DJVU_SOURCES.has(source)) return { envVar: 'DDJVU_PATH', engineName: 'ddjvu' };
    if (source === 'dwg' || source === 'dws' || source === 'dwt') return { envVar: 'DWG2DXF_PATH', engineName: 'dwg2dxf' };
    if (source === 'dgn') return { envVar: 'CADKIT_PATH', engineName: 'cadkit' };
    if (DRAWING_SOURCES.has(source)) return { envVar: 'PDFTOCAIRO_PATH', engineName: 'pdftocairo' };
    // The pictures of a text, Markdown, reStructuredText or HTML document are the pages of its PDF, drawn by Poppler; the office suite writes its Word 97 and RTF files.
    if (DOCUMENT_TEXT_SOURCES.has(source) || source === TABLE_PICTURE_SOURCE) return IMAGE_TARGETS.has(target) ? { envVar: 'PDFTOPPM_PATH', engineName: 'pdftoppm' } : { envVar: 'SOFFICE_PATH', engineName: 'soffice' };
    // A table read from a PDF is written as .xls, and a text or slide document as Word 97 or PowerPoint 97, by the office suite, like every other source of those formats.
    if (!PDF_SOURCES.has(source) || BRIDGED_PDF_TARGETS.has(target)) return { envVar: 'SOFFICE_PATH', engineName: 'soffice' };
    if (target === SVG_TARGET || target === 'dxf' || METAFILE_TARGETS.has(target)) return { envVar: 'PDFTOCAIRO_PATH', engineName: 'pdftocairo' };
    if (POSTSCRIPT_TARGETS.has(target)) return { envVar: 'PDFTOPS_PATH', engineName: 'pdftops' };
    return { envVar: 'PDFTOPPM_PATH', engineName: 'pdftoppm' };
  }

  const fixture = (rel: string) => readFileSync(path.join(FIXTURE_ROOT, rel));
  const SEEDS: Readonly<Record<string, string>> = {
    docx: 'sample.docx',
    xlsx: 'golden/office/multi-sheet-enterprise.xlsx',
    ods: 'golden/office/multi-sheet-enterprise.ods',
    pptx: 'golden/office/drawingml-shapes-presentation.pptx',
    odg: 'office-sources/drawing-two-pages.odg',
    pdf: 'sample.pdf',
    ai: 'sample.pdf',
    parquet: 'parquet/plain-uncompressed.parquet',
  };
  /** Table sources that are text: a small table with a quoted cell. */
  const TABLE_TEXT_SEEDS: Readonly<Record<string, string>> = {
    csv: 'name,amount,note\nwidget,1.5,"a,b"\ngadget,-153.375,plain\n',
    tsv: 'name\tamount\tnote\nwidget\t1.5\ta b\ngadget\t-153.375\tplain\n',
    json: '[{"name":"widget","amount":1.5,"note":"a,b"},{"name":"gadget","amount":-153.375,"note":"plain"}]',
    ndjson: '{"name":"widget","amount":1.5,"note":"a,b"}\n{"name":"gadget","amount":-153.375,"note":"plain"}\n',
    jsonl: '{"name":"widget","amount":1.5,"note":"a,b"}\n{"name":"gadget","amount":-153.375,"note":"plain"}\n',
    yaml: '- {name: widget, amount: 1.5, note: "a,b"}\n- {name: gadget, amount: -153.375, note: plain}\n',
    yml: '- {name: widget, amount: 1.5, note: "a,b"}\n- {name: gadget, amount: -153.375, note: plain}\n',
    xml: '<rows><row><name>widget</name><amount>1.5</amount><note>a,b</note></row><row><name>gadget</name><amount>-153.375</amount><note>plain</note></row></rows>',
  };
  /** Text and markup documents that hold the sentence of the Word seed, so that every output can be read back for it. */
  const DOCUMENT_TEXT_SEEDS: Readonly<Record<string, string>> = {
    txt: `${OFFICE_DOC_TEXT}\n`,
    md: `# Probe heading\n\n${OFFICE_DOC_TEXT}\n`,
    markdown: `# Probe heading\n\n${OFFICE_DOC_TEXT}\n`,
    html: `<!DOCTYPE html><html><head><title>Probe</title></head><body><h1>Probe heading</h1><p>${OFFICE_DOC_TEXT}</p></body></html>`,
    htm: `<!DOCTYPE html><html><head><title>Probe</title></head><body><h1>Probe heading</h1><p>${OFFICE_DOC_TEXT}</p></body></html>`,
    rst: `Probe heading\n=============\n\n${OFFICE_DOC_TEXT}\n`,
  };
  /** The Word variants that are the seed package with the content type of the variant's main part. */
  const WORD_VARIANT_MAIN: Readonly<Record<string, string>> = {
    docm: 'application/vnd.ms-word.document.macroEnabled.main+xml',
    dotx: `${OPENXML}.wordprocessingml.template.main+xml`,
  };
  /** The same for the PowerPoint variants of the seed deck: a template, a slide show and a macro-enabled presentation. */
  const PRESENTATION_VARIANT_MAIN: Readonly<Record<string, string>> = {
    potx: `${OPENXML}.presentationml.template.main+xml`,
    ppsx: `${OPENXML}.presentationml.slideshow.main+xml`,
    pptm: 'application/vnd.ms-powerpoint.presentation.macroEnabled.main+xml',
  };
  const PACKAGE_VARIANTS = new Set([...Object.keys(WORD_VARIANT_MAIN), ...Object.keys(PRESENTATION_VARIANT_MAIN)]);
  beforeAll(async () => {
    const variants: [Readonly<Record<string, string>>, string, string][] = [
      [WORD_VARIANT_MAIN, SEEDS.docx, WORD_MAIN],
      [PRESENTATION_VARIANT_MAIN, SEEDS.pptx, POWERPOINT_MAIN],
    ];
    for (const [mains, seed, plainMain] of variants) {
      for (const [variant, mainType] of Object.entries(mains)) {
        const zip = await JSZip.loadAsync(fixture(seed));
        const types = await zip.file('[Content_Types].xml')!.async('string');
        zip.file('[Content_Types].xml', types.replace(plainMain, mainType));
        realInputs.set(variant, await zip.generateAsync({ type: 'nodebuffer' }));
      }
    }
  });
  /** Sources without a fixture, converted from a seed by the LibreOffice CLI itself. */
  const DERIVED_FROM: Readonly<Record<string, string>> = { doc: 'docx', dot: 'docx', rtf: 'docx', odt: 'docx', xls: 'xlsx', xlsm: 'xlsx', ppt: 'pptx', pps: 'pptx', pot: 'pptx', odp: 'pptx', odd: 'odg' };
  /** The extension LibreOffice writes for a derived source: a drawing template is its .otg export, read back as .odd. */
  const LIBREOFFICE_EXTENSION: Readonly<Record<string, string>> = { odd: 'otg' };

  /** Converts with the soffice CLI directly, outside the engines under test. */
  function sofficeConvert(input: Buffer, from: string, to: string): Buffer {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'native-pair-seed-'));
    try {
      writeFileSync(path.join(dir, `seed.${from}`), input);
      execFileSync('soffice', ['--headless', `-env:UserInstallation=file://${dir}/profile`, '--convert-to', to, '--outdir', dir, path.join(dir, `seed.${from}`)], {
        stdio: 'ignore',
        env: { ...process.env, HOME: dir },
        timeout: NATIVE_TIMEOUT_MS,
      });
      return readFileSync(path.join(dir, `seed.${to}`));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const realInputs = new Map<string, Buffer>();
  function buildRealInput(source: string): Buffer {
    if (TABLE_TEXT_SEEDS[source] !== undefined) return Buffer.from(TABLE_TEXT_SEEDS[source]);
    if (DOCUMENT_TEXT_SEEDS[source] !== undefined) return Buffer.from(DOCUMENT_TEXT_SEEDS[source]);
    const from = DERIVED_FROM[source];
    if (from === undefined) return fixture(SEEDS[source]);
    return sofficeConvert(fixture(SEEDS[from]), from, LIBREOFFICE_EXTENSION[source] ?? source);
  }
  function realInput(source: string): Buffer {
    let input = realInputs.get(source);
    if (!input) {
      input = buildRealInput(source);
      realInputs.set(source, input);
    }
    return input;
  }

  async function headerOnlyOdf(mimetype: string): Promise<Buffer> {
    const zip = new JSZip();
    zip.file('mimetype', mimetype, { compression: 'STORE' });
    zip.file('content.xml', '<?xml version="1.0" encoding="UTF-8"?><office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"/>');
    return zip.generateAsync({ type: 'nodebuffer' });
  }

  /** Input that passes the magic-byte check; the missing engine rejects it before any parsing. */
  async function missingEngineInput(source: string): Promise<Buffer> {
    if (SEEDS[source]) return fixture(SEEDS[source]);
    if (isSubtitleFormat(source)) return fixture(`subtitle/authored.${source}`);
    if (TABLE_TEXT_SEEDS[source] !== undefined) return Buffer.from(TABLE_TEXT_SEEDS[source]);
    if (DOCUMENT_TEXT_SEEDS[source] !== undefined) return Buffer.from(DOCUMENT_TEXT_SEEDS[source]);
    if (PACKAGE_VARIANTS.has(source)) return realInput(source);
    if (source === 'xlsm') return EXTRA_PROBES.xlsm();
    const ebook = await ebookSourceInput(source);
    if (ebook) return ebook;
    if (source === 'rtf') return Buffer.from('{\\rtf1\\ansi Probe paragraph.\\par}', 'latin1');
    if (source === 'odt') return headerOnlyOdf('application/vnd.oasis.opendocument.text');
    if (ODF_MIMETYPE[source]) return headerOnlyOdf(ODF_MIMETYPE[source]);
    if (source === 'key') return headerOnlyOdf('application/x-iwork-keynote-sffkey');
    if (POSTSCRIPT_SOURCES.has(source)) return Buffer.from('%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: 0 0 100 100\nshowpage\n', 'latin1');
    if (XPS_SOURCES.has(source)) return emptyZipPackage();
    if (DJVU_SOURCES.has(source)) return singlePage(64, 64);
    if (source === 'dxf') return DXF_SEED;
    if (source === 'dwf') return EXTRA_PROBES.dwf();
    if (source === 'dwfx') return EXTRA_PROBES.dwfx();
    if (source === 'dwg' || source === 'dws' || source === 'dwt') return Buffer.concat([Buffer.from('AC1015', 'latin1'), Buffer.alloc(OLE_SECTOR_BYTES)]);
    if (source === 'dgn') return Buffer.concat([Buffer.from([0x08, 0x09, 0xfe, 0x02]), Buffer.alloc(OLE_SECTOR_BYTES)]);
    return Buffer.concat([OLE_SIGNATURE, Buffer.alloc(OLE_SECTOR_BYTES - OLE_SIGNATURE.length)]);
  }

  /** A book of each e-book source that the calibre targets are offered for, with the leading bytes its spoof check reads. */
  async function ebookSourceInput(source: string): Promise<Buffer | undefined> {
    const palm = buildMobiFromBytes(Buffer.from('<html><body>probe</body></html>'), { compress: false });
    const zipOf = async (files: Record<string, string>): Promise<Buffer> => {
      const zip = new JSZip();
      for (const [name, data] of Object.entries(files)) zip.file(name, data);
      return zip.generateAsync({ type: 'nodebuffer' });
    };
    switch (source) {
      case 'txt':
      case 'pml':
        return Buffer.from('Probe paragraph.\n');
      case 'html':
      case 'htm':
        return Buffer.from('<!DOCTYPE html><html><body><p>Probe paragraph.</p></body></html>');
      case 'mobi':
      case 'azw':
      case 'azw3':
      case 'prc':
        return palm;
      case 'epub':
        return zipOf({ mimetype: 'application/epub+zip', 'META-INF/container.xml': '<container/>' });
      case 'cbz':
        return buildCbz();
      case 'cbr':
        return buildStoredRar4([{ name: 'page-001.png', data: PNG_SEED }]);
      case 'fb2':
        return Buffer.from(FB2_PROBE, 'utf-8');
      case 'pdb':
        return buildMobi({ textRecords: [Buffer.from('Probe paragraph.')], compression: 1, encoding: 1252, textLength: 16, plainPalmDoc: true });
      case 'lrf':
        return Buffer.concat([Buffer.from([0x4c, 0x00, 0x52, 0x00, 0x46, 0x00, 0x00, 0x00]), Buffer.alloc(120)]);
      case 'rb':
        return simpleRocketBook('<html><body><p>Probe paragraph.</p></body></html>');
      case 'azw4':
        return buildAzw4([await textPdf(['Probe page'])]);
      case 'cbc':
        return buildProbeCbc();
      case 'htmlz':
        return zipOf({ 'index.html': '<html><body><p>Probe paragraph.</p></body></html>' });
      case 'txtz':
        return zipOf({ 'index.txt': 'Probe paragraph.' });
      case 'oeb':
        return Buffer.from(OEB_PROBE_PACKAGE);
      case 'chm':
        return Buffer.concat([Buffer.from('ITSF', 'latin1'), Buffer.alloc(124)]);
      case 'lit':
        return Buffer.concat([Buffer.from('ITOLITLS', 'latin1'), Buffer.alloc(120)]);
      case 'tcr':
        return Buffer.concat([Buffer.from('!!8-Bit!!', 'latin1'), Buffer.alloc(120)]);
      case 'snb':
        return Buffer.concat([Buffer.from('SNBP000B', 'latin1'), Buffer.alloc(120)]);
      default:
        return undefined;
    }
  }

  /** A ZIP package that passes the magic-byte check of a ZIP-based source. */
  function emptyZipPackage(): Promise<Buffer> {
    const zip = new JSZip();
    zip.file('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>');
    return zip.generateAsync({ type: 'nodebuffer' });
  }

  /** A one-page PostScript figure with a stroked path, a filled shape and a line, in a 200 x 100 box. */
  function postscriptProbe(): Buffer {
    return Buffer.from(
      '%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: 0 0 200 100\n%%EndComments\n' +
        '1 0 0 setrgbcolor 2 setlinewidth newpath 20 20 moveto 180 20 lineto stroke\n' +
        '0 0 0 setrgbcolor 30 60 40 20 rectfill showpage\n',
      'latin1'
    );
  }

  async function expectPageImage(buffer: Buffer, target: string): Promise<void> {
    const signature = target === 'png' ? PNG_SIGNATURE : JPEG_SOI;
    expect(buffer.subarray(0, signature.length).equals(signature)).toBe(true);
    const meta = await sharp(buffer).metadata();
    expect(meta.format).toBe(target === 'png' ? 'png' : 'jpeg');
    const { channels } = await sharp(buffer).stats();
    expect(Math.min(...channels.map((c) => c.min))).toBeLessThan(DARK_CHANNEL_MAX);
  }

  async function expectOfficeDocument(buffer: Buffer, target: string): Promise<void> {
    if (target === 'pdf') {
      expect(buffer.subarray(0, PDF_MAGIC.length).equals(PDF_MAGIC)).toBe(true);
      return;
    }
    if (target === 'pptx') {
      const presentation = await JSZip.loadAsync(buffer);
      expect(presentation.file('ppt/presentation.xml')).not.toBeNull();
      return;
    }
    if (target === 'rtf') {
      expect(buffer.subarray(0, 6).toString('latin1')).toBe('{\\rtf1');
      expect(buffer.toString('latin1').replace(/\s+/g, ' ')).toContain(OFFICE_DOC_TEXT);
      return;
    }
    if (OLE_BODY_STREAM[target]) {
      expect(buffer.subarray(0, OLE_SIGNATURE.length).equals(OLE_SIGNATURE)).toBe(true);
      expect(buffer.includes(Buffer.from(OLE_BODY_STREAM[target], 'utf16le'))).toBe(true);
      return;
    }
    const zip = await JSZip.loadAsync(buffer);
    expect(await zip.file('mimetype')?.async('string')).toBe(ODF_MIMETYPE[target]);
    expect(zip.file('content.xml')).not.toBeNull();
  }

  /** The output of a page target, checked against the signature or first line the format's reference defines. */
  async function expectPageTargetOutput(buffer: Buffer, target: string): Promise<void> {
    if (IMAGE_TARGETS.has(target)) {
      await expectPageImage(buffer, target);
    } else if (target === 'pdf') {
      expect(buffer.subarray(0, PDF_MAGIC.length).equals(PDF_MAGIC)).toBe(true);
    } else if (target === 'svg') {
      expect(buffer.toString('utf-8')).toMatch(/<svg[^>]+xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    } else if (target === 'eps' || target === 'ps') {
      expect(buffer.toString('latin1').split('\n')[0]).toBe(target === 'eps' ? '%!PS-Adobe-3.0 EPSF-3.0' : '%!PS-Adobe-3.0');
    } else if (target === 'odd') {
      const drawing = await JSZip.loadAsync(buffer);
      expect(await drawing.file('mimetype')?.async('string')).toBe('application/vnd.oasis.opendocument.graphics-template');
      expect(drawing.file('content.xml')).not.toBeNull();
    } else if (target === 'emf') {
      expect({ record: buffer.readUInt32LE(0), signature: buffer.readUInt32LE(40) }).toEqual({ record: 1, signature: 0x464d4520 });
    } else if (target === 'wmf') {
      const start = buffer.readUInt32LE(0) === 0x9ac6cdd7 ? 22 : 0;
      expect({ type: [1, 2].includes(buffer.readUInt16LE(start)), headerWords: buffer.readUInt16LE(start + 2) }).toEqual({ type: true, headerWords: 9 });
    } else if (target === 'dxf') {
      const lines = buffer.toString('utf-8').trimEnd().split('\n');
      expect(lines.slice(0, 2).map((l) => l.trim())).toEqual(['0', 'SECTION']);
      expect(lines.slice(-2).map((l) => l.trim())).toEqual(['0', 'EOF']);
    } else {
      const signatures = ENCODED_SIGNATURES[target];
      expect(signatures.length === 0 || signatures.some((sig) => buffer.subarray(0, sig.length).equals(sig))).toBe(true);
      if (target === 'avif') expect(buffer.subarray(4, 12).toString('latin1')).toBe('ftypavif');
      if (target === 'webp') expect(buffer.subarray(8, 12).toString('latin1')).toBe('WEBP');
    }
  }

  // skip-ok: part selection: the sharded run executes each of these once, in part 1.
  it.runIf(IS_FIRST_PART)('lists only pairs the registry advertises', () => {
    expect(allNativePairs.filter(([source, target]) => !FORMAT_REGISTRY[source].targetFormats.includes(target))).toEqual([]);
  });

  // skip-ok: part selection: the sharded run executes each of these once, in part 1.
  it.runIf(IS_FIRST_PART)('lists every registry pair that calibre or pandoc converts, so that none is left to the in-process probe', () => {
    const listed = new Set(allNativePairs.map(([source, target]) => `${source}->${target}`));
    const advertised = Object.entries(FORMAT_REGISTRY).flatMap(([source, def]) => def.targetFormats.filter((target) => isCalibreOnlyPair(source, target) || isPandocPair(source, target)).map((target) => `${source}->${target}`));
    expect(advertised.filter((pair) => !listed.has(pair))).toEqual([]);
  });

  it.each(allPartPairs)('%s -> %s fails with EngineUnavailableError when its engine is missing', async (source, target) => {
    const { envVar, engineName } = engineOf(source, target);
    const input = await missingEngineInput(source);
    const run = withMissingBinary(envVar, () => dispatchConversion(input, source, target, {}, `probe.${source}`));
    await expect(run).rejects.toBeInstanceOf(EngineUnavailableError);
    await expect(run).rejects.toMatchObject({ engineName });
    // The engines that run before the missing one are real (LibreOffice starts cold in the first such pair), so this waits as long as
    // the other native tests: a test that times out leaves the override of the next binary set while the following tests run.
  }, NATIVE_TIMEOUT_MS);

  it.skipIf(skipWithoutTools('ffmpeg')).each(subtitlePairs)(
    '%s -> %s converts with FFmpeg (needs ffmpeg)',
    async (source, target) => {
      const result = await dispatchConversion(fixture(`subtitle/authored.${source}`), source, target, {}, `probe.${source}`);
      expect(result.engineUsed).toBe('native-ffmpeg');
      expect(countSubtitleCues(target as SubtitleFormat, result.buffer.toString('utf-8'))).toBeGreaterThan(0);
    },
    NATIVE_TIMEOUT_MS
  );

  it.skipIf(skipWithoutTools('soffice')).each(officeToOffice)(
    '%s -> %s converts with LibreOffice (needs soffice)',
    async (source, target) => {
      const result = await dispatchConversion(realInput(source), source, target, {}, `probe.${source}`);
      expect(result.engineUsed).toMatch(/^native-soffice/);
      await expectOfficeDocument(result.buffer, target);
    },
    NATIVE_TIMEOUT_MS
  );

  it.skipIf(skipWithoutTools('soffice')).each(officeToMarkdown)(
    '%s -> %s writes the text of the seed deck as LibreOffice prints it (needs soffice)',
    async (source, target) => {
      const result = await dispatchConversion(realInput(source), source, target, {}, `probe.${source}`);
      expect(result.buffer.toString('utf-8').split('\n')[0]).toBe('# Enterprise Architecture & Golden VRT CI');
    },
    NATIVE_TIMEOUT_MS
  );

  it.skipIf(skipWithoutTools('soffice', 'pdftoppm')).each(officeToImage)(
    '%s -> %s renders with LibreOffice and Poppler (needs soffice, pdftoppm)',
    async (source, target) => {
      const result = await dispatchConversion(realInput(source), source, target, { multiPageOutput: 'first' }, `probe.${source}`);
      expect(result.engineUsed).toBe('native-poppler');
      await expectPageImage(result.buffer, target);
    },
    NATIVE_TIMEOUT_MS
  );

  it.skipIf(skipWithoutTools('soffice', 'pdftoppm')).each(officeToEncodedPage)(
    '%s -> %s writes the rendered pages with LibreOffice and the page tools (needs soffice, pdftoppm)',
    async (source, target) => {
      const result = await dispatchConversion(realInput(source), source, target, { multiPageOutput: 'first' }, `probe.${source}`);
      expect(result.engineUsed).toBe('native-poppler');
      await expectPageTargetOutput(result.buffer, target);
    },
    NATIVE_TIMEOUT_MS
  );

  it.skipIf(skipWithoutTools('soffice', 'pdftoppm', 'pdftocairo')).each(officeToMetafilePage)(
    '%s -> %s writes the rendered pages with LibreOffice and the metafile writers (needs soffice, pdftoppm, pdftocairo)',
    async (source, target) => {
      const result = await dispatchConversion(realInput(source), source, target, { multiPageOutput: 'first' }, `probe.${source}`);
      expect(result.engineUsed).toBe('native-poppler');
      await expectPageTargetOutput(result.buffer, target);
    },
    NATIVE_TIMEOUT_MS
  );

  it.skipIf(skipWithoutTools('soffice', 'pdftops')).each(officeToPostscriptPage)(
    '%s -> %s writes the rendered pages with LibreOffice and pdftops (needs soffice, pdftops)',
    async (source, target) => {
      const result = await dispatchConversion(realInput(source), source, target, { multiPageOutput: 'first' }, `probe.${source}`);
      expect(result.engineUsed).toBe('native-poppler');
      await expectPageTargetOutput(result.buffer, target);
    },
    NATIVE_TIMEOUT_MS
  );

  it.skipIf(skipWithoutTools('pdftoppm', 'pdftops', 'pdftocairo')).each(pdfToPageFormat)(
    '%s -> %s writes the rendered pages with Poppler and the page tools (needs pdftoppm, pdftops, pdftocairo)',
    async (source, target) => {
      const result = await dispatchConversion(realInput(source), source, target, { multiPageOutput: 'first' }, `probe.${source}`);
      expect(result.engineUsed).toBe('native-poppler');
      await expectPageTargetOutput(result.buffer, target);
    },
    NATIVE_TIMEOUT_MS
  );

  it.skipIf(skipWithoutTools('soffice')).each(pdfToBridgedOffice)(
    '%s -> %s is the office suite\'s export of the document the converter writes of the PDF (needs soffice)',
    async (source, target) => {
      const result = await dispatchConversion(realInput(source), source, target, {}, `probe.${source}`);
      expect(result.engineUsed).toMatch(/^native-soffice/);
      expect(result.buffer.subarray(0, OLE_SIGNATURE.length).equals(OLE_SIGNATURE)).toBe(true);
      expect(result.buffer.includes(Buffer.from(OLE_BODY_STREAM[target], 'utf16le'))).toBe(true);
    },
    NATIVE_TIMEOUT_MS
  );

  it.skipIf(skipWithoutTools('ps2pdf', 'pdftoppm', 'pdftops', 'pdftocairo')).each(postscriptPairs)(
    '%s -> %s draws the PostScript page with the interpreter and the page tools (needs ps2pdf; Ghostscript is not in the CI image)',
    async (source, target) => {
      if (target === 'pdf') {
        const pdf = await dispatchConversion(postscriptProbe(), source, target, {}, `probe.${source}`);
        expect(pdf.engineUsed).toBe('native-postscript');
        await expectPageTargetOutput(pdf.buffer, target);
        return;
      }
      const result = await dispatchConversion(postscriptProbe(), source, target, { multiPageOutput: 'first' }, `probe.${source}`);
      // An EPS figure that becomes a PNG is drawn by the interpreter itself; every other page target goes through Poppler.
      expect(result.engineUsed).toBe(source === 'eps' && target === 'png' ? 'native-postscript' : 'native-poppler');
      await expectPageTargetOutput(result.buffer, target);
    },
    NATIVE_TIMEOUT_MS
  );

  /** Page size in pixels at `dpi`, from the page size in points that pdfinfo reports. */
  function pdfinfoPagePixels(pdf: Buffer, dpi: number): { width: number; height: number } {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'pdf-raster-oracle-'));
    try {
      const file = path.join(dir, 'page.pdf');
      writeFileSync(file, pdf);
      const info = execFileSync('pdfinfo', [file], { encoding: 'utf-8' });
      const size = /Page size:\s+([\d.]+) x ([\d.]+) pts/.exec(info);
      if (!size) throw new Error(`pdfinfo reported no page size: ${info}`);
      return { width: (Number(size[1]) * dpi) / POINTS_PER_INCH, height: (Number(size[2]) * dpi) / POINTS_PER_INCH };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** Renders the first page with pdftocairo, a rasterizer separate from the pdftoppm engine under test. */
  function cairoRender(pdf: Buffer, dpi: number): Buffer {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'pdf-cairo-oracle-'));
    try {
      writeFileSync(path.join(dir, 'page.pdf'), pdf);
      execFileSync('pdftocairo', ['-png', '-r', String(dpi), '-f', '1', '-l', '1', '-singlefile', path.join(dir, 'page.pdf'), path.join(dir, 'oracle')]);
      return readFileSync(path.join(dir, 'oracle.png'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it.skipIf(skipWithoutTools('pdftoppm', 'pdftocairo', 'pdfinfo')).each(pdfToImage)(
    '%s -> %s renders the page with Poppler (needs pdftoppm, pdftocairo, pdfinfo)',
    async (source, target) => {
      const pdf = realInput(source);
      const result = await dispatchConversion(pdf, source, target, { dpi: PDF_RASTER_DPI, multiPageOutput: 'first' }, `probe.${source}`);
      expect(result.engineUsed).toBe('native-poppler');
      const meta = await sharp(result.buffer).metadata();
      expect(meta.format).toBe(target === 'jpg' ? 'jpeg' : target);
      const { width, height } = meta;
      if (width === undefined || height === undefined) throw new Error(`the ${target} render reports no dimensions`);
      const expected = pdfinfoPagePixels(pdf, PDF_RASTER_DPI);
      expect(Math.abs(width - expected.width)).toBeLessThanOrEqual(1);
      expect(Math.abs(height - expected.height)).toBeLessThanOrEqual(1);
      // Same page from an independent rasterizer: the two renders must agree pixel for pixel on average.
      const oracleRender = cairoRender(pdf, PDF_RASTER_DPI);
      const oracleMeta = await sharp(oracleRender).metadata();
      expect(Math.abs((oracleMeta.width ?? 0) - expected.width)).toBeLessThanOrEqual(1);
      expect(Math.abs((oracleMeta.height ?? 0) - expected.height)).toBeLessThanOrEqual(1);
      const size = { width, height };
      const rendered = await sharp(result.buffer).removeAlpha().resize(size).raw().toBuffer();
      const oracle = await sharp(oracleRender).removeAlpha().resize({ ...size, fit: 'fill' }).raw().toBuffer();
      let total = 0;
      for (let i = 0; i < rendered.length; i += 1) total += Math.abs(rendered[i] - oracle[i]);
      expect(total / rendered.length).toBeLessThan(RENDERER_MEAN_DIFF_MAX);
      const { channels } = await sharp(result.buffer).stats();
      expect(Math.min(...channels.map((c) => c.min))).toBeLessThan(DARK_CHANNEL_MAX);
    },
    NATIVE_TIMEOUT_MS
  );

  it.skipIf(skipWithoutTools('pdftocairo')).each(pdfToSvg)(
    '%s -> %s renders with Poppler (needs pdftocairo)',
    async (source, target) => {
      const result = await dispatchConversion(realInput(source), source, target, {}, `probe.${source}`);
      expect(result.engineUsed).toBe('native-poppler');
      const svg = result.buffer.toString('utf-8');
      expect(svg).toMatch(/<svg[^>]+xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
      expect(svg.trimEnd().endsWith('</svg>')).toBe(true);
    },
    NATIVE_TIMEOUT_MS
  );
});
