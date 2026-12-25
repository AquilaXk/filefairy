import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ConversionFailedError,
  DecompressionLimitError,
  UnsupportedOptionError,
  type CustomFontRef,
} from '../types';
import type { IStorageBackend } from '../storage/types';
import { InflateBudget } from './bounded-inflate';
import { decodeSfnt, encodeSfnt, parseFontToSfnt, type ParsedFont, type SfntTable } from './font';
import { looksLikeSfnt } from './font-mac-resource';
import {
  countWoff2Fonts,
  decodeWoff2Fonts,
  Woff2FormatError,
  Woff2LimitError,
  type Woff2DecodedFont,
} from './font-woff2';

/** Maximum validated font faces staged for one LibreOffice job. */
export const MAX_CUSTOM_FONT_FACES = 16;
/** Maximum byte size of a single uploaded custom font file (16 MiB). */
export const MAX_CUSTOM_FONT_FILE_BYTES = 16 * 1024 * 1024;
/** Maximum total decoded SFNT bytes staged across all faces in one job (32 MiB). */
export const MAX_CUSTOM_FONT_TOTAL_DECODED_BYTES = 32 * 1024 * 1024;
/** Maximum length of a custom font storage key string. */
export const MAX_CUSTOM_FONT_KEY_LENGTH = 512;
/** Maximum length of an optional display filename on a custom font ref. */
export const MAX_CUSTOM_FONT_FILENAME_LENGTH = 255;

const MAX_SFNT_TABLES = 256;
const SFNT_OTTO_VERSION = 0x4f54544f;
const WOFF2_SIGNATURE = 'wOF2';
const HEAD_MIN_BYTES = 54;
const HEAD_MAGIC_OFFSET = 12;
const HEAD_MAGIC_NUMBER = 0x5f0f3cf5;
const MAXP_MIN_BYTES = 6;
const ASCII_PRINTABLE_MIN = 0x20;
const ASCII_PRINTABLE_MAX = 0x7e;
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
const WINDOWS_DRIVE_PATTERN = /^[A-Za-z]:/;
const URI_SCHEME_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*:/;

export type CustomFontRefusalReason =
  | 'invalid-options'
  | 'too-many-faces'
  | 'invalid-storage-key'
  | 'symlink-rejected'
  | 'missing-font'
  | 'file-too-large'
  | 'total-size-exceeded'
  | 'invalid-format'
  | 'corrupt-font'
  | 'invalid-path';

/** Stable typed refusal for invalid, oversized, or malicious custom font bundles (HTTP 400). */
export class CustomFontError extends UnsupportedOptionError {
  readonly reason: CustomFontRefusalReason;

  constructor(reason: CustomFontRefusalReason, message: string) {
    super(message);
    this.name = 'CustomFontError';
    this.reason = reason;
  }
}

export interface NormalizedCustomFontRef {
  storageKey: string;
  filename?: string;
}

export interface ValidatedCustomFontFace {
  buffer: Buffer;
  extension: 'ttf' | 'otf';
  fontFamily: string;
}

export interface StagedCustomFonts {
  fontsDir: string;
  fontconfigFile: string;
  faceCount: number;
  totalDecodedBytes: number;
  cleanup: () => Promise<void>;
}

export type CustomFontLoader = (ref: NormalizedCustomFontRef) => Promise<Buffer>;

export interface StageCustomFontsOptions {
  /** Cache directory placed inside the job's writable workDir (e.g. `path.join(jobSubdir, 'fc-cache')`). */
  cacheDir: string;
  /** Optional parent directory for the ephemeral read-only `fontsDir`; must lie outside `jobSubdir`. */
  stagingParentDir?: string;
  /** Optional storage backend override (defaults to the configured `storageProvider`). */
  storage?: Pick<IStorageBackend, 'stat' | 'getObject'>;
  /** Optional custom loader for testing or pre-resolved storage reads. */
  loadFont?: CustomFontLoader;
}

/** Validates that a storage key is a safe relative object key without traversal or control characters. */
export function assertSafeCustomFontKey(key: unknown, index?: number): asserts key is string {
  const label = index === undefined ? 'customFonts storageKey' : `customFonts[${index}]`;
  if (typeof key !== 'string' || key.length === 0 || key.length > MAX_CUSTOM_FONT_KEY_LENGTH) {
    throw new CustomFontError(
      'invalid-storage-key',
      `${label} must be a non-empty storage key of at most ${MAX_CUSTOM_FONT_KEY_LENGTH} characters.`
    );
  }
  if (
    CONTROL_CHAR_PATTERN.test(key) ||
    key.startsWith('/') ||
    key.includes('\\') ||
    WINDOWS_DRIVE_PATTERN.test(key) ||
    URI_SCHEME_PATTERN.test(key)
  ) {
    throw new CustomFontError('invalid-storage-key', `${label} contains a forbidden path prefix or control character.`);
  }
  const segments = key.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new CustomFontError('invalid-storage-key', `${label} contains an invalid or traversal path segment.`);
    }
  }
}

function assertSafeFilename(filename: unknown, index: number): string | undefined {
  if (filename === undefined) return undefined;
  if (
    typeof filename !== 'string' ||
    filename.length === 0 ||
    filename.length > MAX_CUSTOM_FONT_FILENAME_LENGTH ||
    CONTROL_CHAR_PATTERN.test(filename) ||
    filename.includes('/') ||
    filename.includes('\\') ||
    filename === '.' ||
    filename === '..'
  ) {
    throw new CustomFontError(
      'invalid-options',
      `customFonts[${index}].filename must be a safe leaf filename of at most ${MAX_CUSTOM_FONT_FILENAME_LENGTH} characters.`
    );
  }
  return filename;
}

/** Validates and normalizes `options.customFonts` fail-closed. */
export function assertValidCustomFontRefs(raw: unknown): NormalizedCustomFontRef[] {
  if (!Array.isArray(raw)) {
    throw new CustomFontError('invalid-options', 'customFonts must be an array of storage key references.');
  }
  if (raw.length > MAX_CUSTOM_FONT_FACES) {
    throw new CustomFontError(
      'too-many-faces',
      `customFonts accepts at most ${MAX_CUSTOM_FONT_FACES} font entries, received ${raw.length}.`
    );
  }
  return raw.map((entry, index) => {
    if (typeof entry === 'string') {
      assertSafeCustomFontKey(entry, index);
      return { storageKey: entry };
    }
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new CustomFontError('invalid-options', `customFonts[${index}] must be a storage key string or { storageKey } object.`);
    }
    const record = entry as Record<string, unknown>;
    const allowedKeys = Object.keys(record).every((k) => k === 'storageKey' || k === 'filename');
    if (!allowedKeys) {
      throw new CustomFontError('invalid-options', `customFonts[${index}] contains unsupported properties.`);
    }
    assertSafeCustomFontKey(record.storageKey, index);
    const filename = assertSafeFilename(record.filename, index);
    return filename === undefined ? { storageKey: record.storageKey } : { storageKey: record.storageKey, filename };
  });
}

export interface CustomFontsOptionsCarrier {
  options?: { customFonts?: unknown };
}

export interface CustomFontsGraphLike {
  nodes?: Record<string, object | undefined>;
}

function collectKeysFromRawCustomFonts(raw: unknown, out: Set<string>): void {
  if (raw === undefined) return;
  for (const ref of assertValidCustomFontRefs(raw)) {
    out.add(ref.storageKey);
  }
}

function customFontsFromCarrier(carrier: object | undefined): unknown {
  if (!carrier || !('options' in carrier)) return undefined;
  const options = (carrier as { options?: unknown }).options;
  if (!options || typeof options !== 'object' || !('customFonts' in options)) return undefined;
  return (options as { customFonts?: unknown }).customFonts;
}

/**
 * Collects every unique validated `storageKey` referenced by `options.customFonts` across top-level options,
 * graph nodes, and task definitions. Throws `CustomFontError` fail-closed on malformed `customFonts` entries.
 */
export function collectCustomFontStorageKeys(
  options?: { customFonts?: unknown },
  graph?: CustomFontsGraphLike,
  tasks?: readonly (object | undefined)[] | Record<string, object | undefined>
): string[] {
  const keys = new Set<string>();
  collectKeysFromRawCustomFonts(options?.customFonts, keys);
  if (graph?.nodes && typeof graph.nodes === 'object') {
    for (const node of Object.values(graph.nodes)) {
      collectKeysFromRawCustomFonts(customFontsFromCarrier(node), keys);
    }
  }
  if (Array.isArray(tasks)) {
    for (const task of tasks) {
      collectKeysFromRawCustomFonts(customFontsFromCarrier(task), keys);
    }
  } else if (tasks && typeof tasks === 'object') {
    for (const task of Object.values(tasks)) {
      collectKeysFromRawCustomFonts(customFontsFromCarrier(task), keys);
    }
  }
  return [...keys];
}

function isPrintableTag(tag: string): boolean {
  if (tag.length !== 4) return false;
  for (let i = 0; i < 4; i++) {
    const code = tag.charCodeAt(i);
    if (code < ASCII_PRINTABLE_MIN || code > ASCII_PRINTABLE_MAX) return false;
  }
  return true;
}

function assertValidSfntStructure(font: ParsedFont, label: string): void {
  const tags = Object.keys(font.tables);
  if (tags.length < 2 || tags.length > MAX_SFNT_TABLES) {
    throw new CustomFontError('corrupt-font', `${label} has an invalid SFNT table count (${tags.length}).`);
  }
  for (const tag of tags) {
    if (!isPrintableTag(tag)) {
      throw new CustomFontError('corrupt-font', `${label} contains a non-printable SFNT table tag.`);
    }
  }
  const head = font.tables['head'];
  if (!head || head.data.length < HEAD_MIN_BYTES) {
    throw new CustomFontError('corrupt-font', `${label} is missing a valid SFNT 'head' table.`);
  }
  if (head.data.readUInt32BE(HEAD_MAGIC_OFFSET) !== HEAD_MAGIC_NUMBER) {
    throw new CustomFontError('corrupt-font', `${label} has an invalid SFNT 'head' magic number.`);
  }
  const maxp = font.tables['maxp'];
  if (!maxp || maxp.data.length < MAXP_MIN_BYTES) {
    throw new CustomFontError('corrupt-font', `${label} is missing a valid SFNT 'maxp' table.`);
  }
}

function parsedFontFromWoff2(decoded: Woff2DecodedFont, defaultName: string): ParsedFont {
  const tables: Record<string, SfntTable> = {};
  for (const table of decoded.tables) {
    tables[table.tag] = {
      tag: table.tag,
      checkSum: table.checkSum,
      offset: 0,
      length: table.data.length,
      data: table.data,
    };
  }
  return {
    sfntVersion: decoded.flavor,
    flavor: decoded.flavor === SFNT_OTTO_VERSION ? 'OTTO' : 'TrueType',
    numTables: decoded.tables.length,
    tables,
    fontFamily: defaultName,
  };
}

function chargeDecodedBudget(budget: InflateBudget, bytes: number, label: string): void {
  try {
    budget.charge(bytes, label);
  } catch (err) {
    if (err instanceof DecompressionLimitError) {
      throw new CustomFontError(
        'total-size-exceeded',
        `Custom font bundle exceeds the ${MAX_CUSTOM_FONT_TOTAL_DECODED_BYTES}-byte total decoded limit.`
      );
    }
    throw err;
  }
}

function validateWoff2Faces(
  bytes: Buffer,
  label: string,
  budget: InflateBudget,
  remainingFaces: number
): ValidatedCustomFontFace[] {
  let faceCount: number;
  try {
    faceCount = countWoff2Fonts(bytes);
  } catch (err) {
    if (err instanceof Woff2LimitError) {
      throw new CustomFontError('total-size-exceeded', `${label}: ${err.message}`);
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw new CustomFontError('corrupt-font', `${label} is not a valid WOFF2 font: ${detail}`);
  }
  if (faceCount < 1) {
    throw new CustomFontError('corrupt-font', `${label} contains no font faces.`);
  }
  if (faceCount > remainingFaces) {
    throw new CustomFontError(
      'too-many-faces',
      `Custom font bundle exceeds the maximum of ${MAX_CUSTOM_FONT_FACES} faces.`
    );
  }

  let decodedFonts: Woff2DecodedFont[];
  try {
    decodedFonts = decodeWoff2Fonts(bytes);
  } catch (err) {
    if (err instanceof Woff2LimitError) {
      throw new CustomFontError('total-size-exceeded', `${label}: ${err.message}`);
    }
    if (err instanceof Woff2FormatError || err instanceof ConversionFailedError) {
      throw new CustomFontError('corrupt-font', `${label} is corrupt: ${err.message}`);
    }
    throw new CustomFontError('corrupt-font', `${label} could not be decoded as WOFF2.`);
  }

  const faces: ValidatedCustomFontFace[] = [];
  for (let i = 0; i < decodedFonts.length; i++) {
    const faceLabel = decodedFonts.length > 1 ? `${label}#${i}` : label;
    const parsed = parsedFontFromWoff2(decodedFonts[i], faceLabel);
    assertValidSfntStructure(parsed, faceLabel);
    const sfntBuffer = encodeSfnt(parsed, parsed.sfntVersion);
    chargeDecodedBudget(budget, sfntBuffer.length, faceLabel);
    const verified = decodeSfnt(sfntBuffer, faceLabel);
    assertValidSfntStructure(verified, faceLabel);
    faces.push({
      buffer: sfntBuffer,
      extension: verified.sfntVersion === SFNT_OTTO_VERSION ? 'otf' : 'ttf',
      fontFamily: verified.fontFamily,
    });
  }
  return faces;
}

function validateSfntFace(
  bytes: Buffer,
  label: string,
  budget: InflateBudget,
  remainingFaces: number
): ValidatedCustomFontFace {
  if (remainingFaces < 1) {
    throw new CustomFontError(
      'too-many-faces',
      `Custom font bundle exceeds the maximum of ${MAX_CUSTOM_FONT_FACES} faces.`
    );
  }
  const declaredFormat = bytes.readUInt32BE(0) === SFNT_OTTO_VERSION ? 'otf' : 'ttf';
  let parsed: ParsedFont;
  try {
    parsed = parseFontToSfnt(bytes, declaredFormat, label);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new CustomFontError('corrupt-font', `${label} is not a valid SFNT font: ${detail}`);
  }
  assertValidSfntStructure(parsed, label);
  const canonical = encodeSfnt(parsed, parsed.sfntVersion);
  chargeDecodedBudget(budget, Math.max(bytes.length, canonical.length), label);
  return {
    buffer: canonical,
    extension: parsed.sfntVersion === SFNT_OTTO_VERSION ? 'otf' : 'ttf',
    fontFamily: parsed.fontFamily,
  };
}

/**
 * Validates one custom font buffer (TTF, OTF, or WOFF2) fail-closed and transcodes WOFF2 to canonical SFNT.
 */
export function validateCustomFontBuffer(
  bytes: Buffer,
  label: string,
  budget: InflateBudget = new InflateBudget(MAX_CUSTOM_FONT_TOTAL_DECODED_BYTES),
  remainingFaces: number = MAX_CUSTOM_FONT_FACES
): ValidatedCustomFontFace[] {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
    throw new CustomFontError('corrupt-font', `${label} is empty (0 bytes).`);
  }
  if (bytes.length > MAX_CUSTOM_FONT_FILE_BYTES) {
    throw new CustomFontError(
      'file-too-large',
      `${label} is ${bytes.length} bytes, exceeding the ${MAX_CUSTOM_FONT_FILE_BYTES}-byte per-file limit.`
    );
  }
  if (bytes.length >= 4 && bytes.toString('ascii', 0, 4) === WOFF2_SIGNATURE) {
    return validateWoff2Faces(bytes, label, budget, remainingFaces);
  }
  if (looksLikeSfnt(bytes)) {
    return [validateSfntFace(bytes, label, budget, remainingFaces)];
  }
  throw new CustomFontError(
    'invalid-format',
    `${label} has unsupported magic bytes; only TTF, OTF, and WOFF2 custom fonts are allowed.`
  );
}

/**
 * Reads a local staged font file strictly under `allowedRoot`, refusing path traversal, symlinks, and oversized files.
 */
export async function readLocalCustomFontFile(filePath: string, allowedRoot: string): Promise<Buffer> {
  if (CONTROL_CHAR_PATTERN.test(filePath) || CONTROL_CHAR_PATTERN.test(allowedRoot)) {
    throw new CustomFontError('invalid-path', 'Font file path contains forbidden control characters.');
  }
  const realRoot = await fs.promises.realpath(allowedRoot);
  const resolvedTarget = path.resolve(realRoot, filePath);
  const relative = path.relative(realRoot, resolvedTarget);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new CustomFontError('invalid-path', 'Font file path escapes the allowed staging root.');
  }

  let current = realRoot;
  for (const segment of relative.split(path.sep)) {
    current = path.join(current, segment);
    const stat = await fs.promises.lstat(current).catch(() => null);
    if (!stat) {
      throw new CustomFontError('missing-font', 'Custom font file does not exist.');
    }
    if (stat.isSymbolicLink()) {
      throw new CustomFontError('symlink-rejected', 'Symbolic links are not allowed for custom font files.');
    }
  }

  const finalStat = await fs.promises.lstat(resolvedTarget);
  if (!finalStat.isFile()) {
    throw new CustomFontError('invalid-path', 'Custom font target must be a regular file.');
  }
  if (finalStat.size > MAX_CUSTOM_FONT_FILE_BYTES) {
    throw new CustomFontError(
      'file-too-large',
      `Custom font file is ${finalStat.size} bytes, exceeding the ${MAX_CUSTOM_FONT_FILE_BYTES}-byte limit.`
    );
  }
  return fs.promises.readFile(resolvedTarget);
}

async function assertRegularBackingFileIfPresent(filePath: string | undefined): Promise<void> {
  if (!filePath) return;
  const stat = await fs.promises.lstat(filePath).catch(() => null);
  if (!stat) return;
  if (stat.isSymbolicLink()) {
    throw new CustomFontError('symlink-rejected', 'Custom font storage object must not be a symbolic link.');
  }
  if (!stat.isFile()) {
    throw new CustomFontError('invalid-path', 'Custom font storage object must be a regular file.');
  }
  if (stat.size > MAX_CUSTOM_FONT_FILE_BYTES) {
    throw new CustomFontError(
      'file-too-large',
      `Custom font file is ${stat.size} bytes, exceeding the ${MAX_CUSTOM_FONT_FILE_BYTES}-byte limit.`
    );
  }
}

async function loadFromStorage(
  ref: NormalizedCustomFontRef,
  storage?: Pick<IStorageBackend, 'stat' | 'getObject'>
): Promise<Buffer> {
  const backend = storage ?? (await import('../storage')).storageProvider;
  const meta = await backend.stat(ref.storageKey);
  if (meta && meta.size > MAX_CUSTOM_FONT_FILE_BYTES) {
    throw new CustomFontError(
      'file-too-large',
      `Custom font '${ref.storageKey}' is ${meta.size} bytes, exceeding the ${MAX_CUSTOM_FONT_FILE_BYTES}-byte limit.`
    );
  }
  const stored = await backend.getObject(ref.storageKey);
  if (!stored) {
    throw new CustomFontError('missing-font', `Custom font '${ref.storageKey}' was not found in storage.`);
  }
  try {
    await assertRegularBackingFileIfPresent(stored.filePath);
    if (stored.size > MAX_CUSTOM_FONT_FILE_BYTES || stored.buffer.length > MAX_CUSTOM_FONT_FILE_BYTES) {
      throw new CustomFontError(
        'file-too-large',
        `Custom font '${ref.storageKey}' exceeds the ${MAX_CUSTOM_FONT_FILE_BYTES}-byte limit.`
      );
    }
    return Buffer.from(stored.buffer);
  } finally {
    await stored.release?.().catch(() => undefined);
  }
}

function escapeXmlText(value: string): string {
  if (CONTROL_CHAR_PATTERN.test(value)) {
    throw new CustomFontError('invalid-path', 'Fontconfig path contains forbidden control characters.');
  }
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

/** Builds a minimal, XML-escaped fontconfig file scoping only the system fonts plus this job's read-only `fontsDir`. */
export function renderCustomFontconfigXml(fontsDir: string, cacheDir: string): string {
  return [
    '<?xml version="1.0"?>',
    '<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">',
    '<fontconfig>',
    '  <include>/etc/fonts/fonts.conf</include>',
    `  <dir>${escapeXmlText(fontsDir)}</dir>`,
    `  <cachedir>${escapeXmlText(cacheDir)}</cachedir>`,
    '</fontconfig>',
    '',
  ].join('\n');
}

function isSameOrInside(candidate: string, ancestor: string): boolean {
  const rel = path.relative(path.resolve(ancestor), path.resolve(candidate));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

async function cleanupFontsDirectory(fontsDir: string): Promise<void> {
  try {
    await fs.promises.chmod(fontsDir, 0o700);
  } catch {
    // Directory may already be removed.
  }
  await fs.promises.rm(fontsDir, { recursive: true, force: true });
}

/**
 * Validates, transcodes (WOFF2 -> SFNT), and stages custom fonts for a single LibreOffice job.
 *
 * Isolation invariant:
 * - Never modifies `/usr/share/fonts`, `/var/cache/fontconfig`, or any shared LibreOffice profile template.
 * - Creates an ephemeral `fontsDir` outside `jobSubdir` containing `0o444` regular files and locks `fontsDir` to `0o500`.
 * - Caller MUST pass `readDirs: [..., staged.fontsDir]` and `env: { FONTCONFIG_FILE: staged.fontconfigFile }` and invoke
 *   `staged.cleanup()` in `finally`.
 */
export async function stageCustomFonts(
  refs: readonly CustomFontRef[],
  options: StageCustomFontsOptions
): Promise<StagedCustomFonts> {
  const normalized = assertValidCustomFontRefs(refs);
  if (normalized.length === 0) {
    throw new CustomFontError('invalid-options', 'customFonts must contain at least one font reference when staging.');
  }

  const cacheDir = path.resolve(options.cacheDir);
  if (CONTROL_CHAR_PATTERN.test(cacheDir)) {
    throw new CustomFontError('invalid-path', 'Fontconfig cacheDir contains forbidden control characters.');
  }
  const jobSubdir = path.dirname(cacheDir);
  const stagingParent = path.resolve(options.stagingParentDir ?? os.tmpdir());
  if (isSameOrInside(stagingParent, jobSubdir)) {
    throw new CustomFontError('invalid-path', 'Custom font staging directory must lie outside the job working directory.');
  }

  const loader: CustomFontLoader = options.loadFont ?? ((ref) => loadFromStorage(ref, options.storage));
  const budget = new InflateBudget(MAX_CUSTOM_FONT_TOTAL_DECODED_BYTES);
  const faces: ValidatedCustomFontFace[] = [];

  for (let i = 0; i < normalized.length; i++) {
    const ref = normalized[i];
    const remaining = MAX_CUSTOM_FONT_FACES - faces.length;
    if (remaining <= 0) {
      throw new CustomFontError(
        'too-many-faces',
        `Custom font bundle exceeds the maximum of ${MAX_CUSTOM_FONT_FACES} faces.`
      );
    }
    const rawBytes = await loader(ref);
    const label = ref.filename ?? `customFonts[${i}]`;
    const validated = validateCustomFontBuffer(rawBytes, label, budget, remaining);
    faces.push(...validated);
  }

  const fontsDir = await fs.promises.mkdtemp(path.join(stagingParent, 'easyconvert-custom-fonts-'));
  let cleaned = false;
  const cleanup = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;
    await cleanupFontsDirectory(fontsDir);
  };

  try {
    await fs.promises.mkdir(cacheDir, { recursive: true, mode: 0o700 });
    let totalDecodedBytes = 0;
    for (let i = 0; i < faces.length; i++) {
      const face = faces[i];
      const filePath = path.join(fontsDir, `font-${String(i).padStart(2, '0')}.${face.extension}`);
      await fs.promises.writeFile(filePath, face.buffer, { mode: 0o444 });
      await fs.promises.chmod(filePath, 0o444);
      totalDecodedBytes += face.buffer.length;
    }

    const fontconfigFile = path.join(fontsDir, 'fonts.conf');
    const xml = renderCustomFontconfigXml(fontsDir, cacheDir);
    await fs.promises.writeFile(fontconfigFile, xml, { encoding: 'utf8', mode: 0o444 });
    await fs.promises.chmod(fontconfigFile, 0o444);
    await fs.promises.chmod(fontsDir, 0o500);

    return {
      fontsDir,
      fontconfigFile,
      faceCount: faces.length,
      totalDecodedBytes,
      cleanup,
    };
  } catch (err) {
    await cleanup().catch(() => undefined);
    throw err;
  }
}
