/**
 * Clean-room ICC v2.1.0 (ICC.1:2001-04) sRGB Display (`mntr`) matrix/TRC profile for PDF/A-2b/3b OutputIntents.
 *
 * Provenance: Generated programmatically from the public IEC 61966-2-1 sRGB specification and ICC.1:2001-04
 * profile structure (Bradford-adapted D50 RGB colorants matching ICC.1 Annex D and a 1024-entry sampled
 * sRGB electro-optical transfer curve). No third-party binary profile bytes are copied.
 *
 * Kept strictly browser-safe (Uint8Array/DataView only, zero Node built-ins) so `ocr-pdf-combiner.ts`
 * can stay bundled for client/edge OCR.
 */

export const PDFA_SRGB_OUTPUT_CONDITION = 'sRGB IEC61966-2.1';
export const PDFA_SRGB_REGISTRY_NAME = 'http://www.color.org';

const ICC_HEADER_BYTES = 128;
const ICC_TAG_COUNT_BYTES = 4;
const ICC_TAG_RECORD_BYTES = 12;
const ICC_VERSION_2_1_0 = 0x02100000;
const S15_FIXED16_SCALE = 65_536;
const U16_MAX = 65_535;
const XYZ_TAG_BYTES = 20;
const DESC_SCRIPT_CODE_BYTES = 67;
const TRC_SAMPLE_COUNT = 1024;
const SRGB_LINEAR_THRESHOLD = 0.04045;
const SRGB_LINEAR_SLOPE = 12.92;
const SRGB_OFFSET = 0.055;
const SRGB_GAMMA = 2.4;

/** ICC.1 D50 Profile Connection Space illuminant. */
const D50_ILLUMINANT: readonly [number, number, number] = [0.96420288, 1.0, 0.8249054];
/** IEC 61966-2-1 sRGB colorants adapted to D50 (Bradford, ICC.1 Annex D). */
const SRGB_RED_XYZ: readonly [number, number, number] = [0.4360747, 0.2225045, 0.0139322];
const SRGB_GREEN_XYZ: readonly [number, number, number] = [0.3850649, 0.7168786, 0.0971045];
const SRGB_BLUE_XYZ: readonly [number, number, number] = [0.1430804, 0.0606169, 0.7141733];
const BLACK_POINT_XYZ: readonly [number, number, number] = [0, 0, 0];

const DESCRIPTION_TEXT = 'sRGB IEC61966-2.1';
const COPYRIGHT_TEXT = 'Public domain IEC 61966-2-1 sRGB v2 profile';

function writeAscii(target: Uint8Array, offset: number, text: string): void {
  for (let i = 0; i < text.length; i += 1) {
    target[offset + i] = text.charCodeAt(i) & 0x7f;
  }
}

function toS15Fixed16(value: number): number {
  return Math.round(value * S15_FIXED16_SCALE);
}

function makeXyzTag(coords: readonly [number, number, number]): Uint8Array {
  const buf = new Uint8Array(XYZ_TAG_BYTES);
  const view = new DataView(buf.buffer);
  writeAscii(buf, 0, 'XYZ ');
  view.setInt32(8, toS15Fixed16(coords[0]), false);
  view.setInt32(12, toS15Fixed16(coords[1]), false);
  view.setInt32(16, toS15Fixed16(coords[2]), false);
  return buf;
}

/** ICC.1:2001-04 §6.5.17 `textDescriptionType` including the mandatory 67-byte Macintosh ScriptCode block. */
function makeDescTag(text: string): Uint8Array {
  const asciiCount = text.length + 1;
  const totalBytes = 12 + asciiCount + 4 + 4 + 2 + 1 + DESC_SCRIPT_CODE_BYTES;
  const buf = new Uint8Array(totalBytes);
  const view = new DataView(buf.buffer);
  writeAscii(buf, 0, 'desc');
  view.setUint32(8, asciiCount, false);
  writeAscii(buf, 12, text);
  return buf;
}

function makeTextTag(text: string): Uint8Array {
  const buf = new Uint8Array(8 + text.length + 1);
  writeAscii(buf, 0, 'text');
  writeAscii(buf, 8, text);
  return buf;
}

function makeSrgbCurveTag(): Uint8Array {
  const buf = new Uint8Array(12 + TRC_SAMPLE_COUNT * 2);
  const view = new DataView(buf.buffer);
  writeAscii(buf, 0, 'curv');
  view.setUint32(8, TRC_SAMPLE_COUNT, false);
  const last = TRC_SAMPLE_COUNT - 1;
  for (let i = 0; i < TRC_SAMPLE_COUNT; i += 1) {
    const encoded = i / last;
    const linear =
      encoded <= SRGB_LINEAR_THRESHOLD
        ? encoded / SRGB_LINEAR_SLOPE
        : ((encoded + SRGB_OFFSET) / (1 + SRGB_OFFSET)) ** SRGB_GAMMA;
    view.setUint16(12 + i * 2, Math.round(Math.min(1, Math.max(0, linear)) * U16_MAX), false);
  }
  return buf;
}

function align4(length: number): number {
  return (length + 3) & ~3;
}

let cachedSrgbProfile: Uint8Array | null = null;

function buildPdfASrgbIccProfile(): Uint8Array {
  const payloads: ReadonlyArray<{ key: string; bytes: Uint8Array }> = [
    { key: 'desc', bytes: makeDescTag(DESCRIPTION_TEXT) },
    { key: 'cprt', bytes: makeTextTag(COPYRIGHT_TEXT) },
    { key: 'wtpt', bytes: makeXyzTag(D50_ILLUMINANT) },
    { key: 'bkpt', bytes: makeXyzTag(BLACK_POINT_XYZ) },
    { key: 'rXYZ', bytes: makeXyzTag(SRGB_RED_XYZ) },
    { key: 'gXYZ', bytes: makeXyzTag(SRGB_GREEN_XYZ) },
    { key: 'bXYZ', bytes: makeXyzTag(SRGB_BLUE_XYZ) },
    { key: 'trc', bytes: makeSrgbCurveTag() },
  ];

  // rTRC, gTRC, and bTRC share the identical sRGB tone curve payload to keep the profile compact.
  const tagMap: ReadonlyArray<readonly [string, string]> = [
    ['desc', 'desc'],
    ['cprt', 'cprt'],
    ['wtpt', 'wtpt'],
    ['bkpt', 'bkpt'],
    ['rXYZ', 'rXYZ'],
    ['gXYZ', 'gXYZ'],
    ['bXYZ', 'bXYZ'],
    ['rTRC', 'trc'],
    ['gTRC', 'trc'],
    ['bTRC', 'trc'],
  ];

  let cursor = ICC_HEADER_BYTES + ICC_TAG_COUNT_BYTES + tagMap.length * ICC_TAG_RECORD_BYTES;
  const layout = new Map<string, { offset: number; size: number; bytes: Uint8Array }>();
  for (const payload of payloads) {
    layout.set(payload.key, { offset: cursor, size: payload.bytes.length, bytes: payload.bytes });
    cursor += align4(payload.bytes.length);
  }

  const profile = new Uint8Array(cursor);
  const view = new DataView(profile.buffer);
  view.setUint32(0, cursor, false);
  view.setUint32(8, ICC_VERSION_2_1_0, false);
  writeAscii(profile, 12, 'mntr');
  writeAscii(profile, 16, 'RGB ');
  writeAscii(profile, 20, 'XYZ ');
  view.setUint16(24, 2024, false);
  view.setUint16(26, 1, false);
  view.setUint16(28, 1, false);
  writeAscii(profile, 36, 'acsp');
  view.setInt32(68, toS15Fixed16(D50_ILLUMINANT[0]), false);
  view.setInt32(72, toS15Fixed16(D50_ILLUMINANT[1]), false);
  view.setInt32(76, toS15Fixed16(D50_ILLUMINANT[2]), false);

  view.setUint32(ICC_HEADER_BYTES, tagMap.length, false);
  for (let i = 0; i < tagMap.length; i += 1) {
    const [sig, key] = tagMap[i];
    const record = layout.get(key)!;
    const entryOffset = ICC_HEADER_BYTES + ICC_TAG_COUNT_BYTES + i * ICC_TAG_RECORD_BYTES;
    writeAscii(profile, entryOffset, sig);
    view.setUint32(entryOffset + 4, record.offset, false);
    view.setUint32(entryOffset + 8, record.size, false);
  }
  for (const record of layout.values()) {
    profile.set(record.bytes, record.offset);
  }
  return profile;
}

/** Returns a fresh view over the cached ICC v2.1.0 sRGB profile bytes. */
export function getPdfASrgbIccProfile(): Uint8Array {
  if (cachedSrgbProfile === null) {
    cachedSrgbProfile = buildPdfASrgbIccProfile();
  }
  return new Uint8Array(cachedSrgbProfile);
}
