import { InflateBudget, MAX_STREAM_INFLATE_BYTES, inflatePdfFlate } from './bounded-inflate';
import { CidWidthReader } from './pdf-cid-widths';
import {
  PREDICTOR_PNG_MAX,
  PREDICTOR_PNG_MIN,
  PREDICTOR_TIFF,
  type PredictorParams,
  decodeAscii85,
  decodeAsciiHex,
  predictorRowBytes,
  undoPredictor,
} from './pdf-filters';
import type { CompositeFontDictionary, SimpleFontDictionary } from './pdf-font-dictionaries';
import { type PdfDict, type PdfValue, PdfStructureError, isArray, isDict, isName } from './pdf-values';

const DEFAULT_BITS_PER_COMPONENT = 8;
/** Colour components a predictor row may carry (section 7.4.4.4 sets no bound; DeviceN allows 32). */
const MAX_PREDICTOR_COLORS = 32;
const PREDICTOR_BIT_DEPTHS = new Set([1, 2, 4, 8, 16]);
const ASCII_HEX_FILTERS = new Set(['ASCIIHexDecode', 'AHx']);
const ASCII85_FILTERS = new Set(['ASCII85Decode', 'A85']);
const FLATE_FILTERS = new Set(['FlateDecode', 'Fl']);
const DECODABLE_FILTERS = new Set([...ASCII_HEX_FILTERS, ...ASCII85_FILTERS, ...FLATE_FILTERS]);

/** The filters pdf.js hands to its WebAssembly picture decoders, with their abbreviations (`Parser.makeFilter`, pdf.worker.mjs 17658-17675). */
export const JPX_FILTERS: ReadonlySet<string> = new Set(['JPXDecode', 'JPX']);
export const JBIG2_FILTERS: ReadonlySet<string> = new Set(['JBIG2Decode']);
export const CCITT_FILTERS: ReadonlySet<string> = new Set(['CCITTFaxDecode', 'CCF']);
export const PICTURE_CODEC_FILTERS: ReadonlySet<string> = new Set([...JPX_FILTERS, ...JBIG2_FILTERS, ...CCITT_FILTERS]);

const SIMPLE_FONT_SUBTYPES = new Set(['Type1', 'MMType1', 'TrueType', 'Type3']);
const SIMPLE_FONT_CODES = 256;

/** One filter of a stream's chain, with its /DecodeParms dictionary. */
export interface PdfFilterStage {
  name: string;
  parms: PdfDict | null;
}

/**
 * The filters of a stream in decoding order from its /Filter and /DecodeParms values, each with its parameter dictionary.
 * `resolve` follows a reference; an inline image, which has none, passes a function that returns its argument.
 */
export function filterStages(
  filters: PdfValue,
  parms: PdfValue,
  resolve: (value: PdfValue | undefined) => PdfValue
): PdfFilterStage[] {
  const names: string[] = [];
  if (isName(filters)) names.push(filters.value);
  if (isArray(filters)) {
    for (const item of filters.items) {
      const name = resolve(item);
      if (isName(name)) names.push(name.value);
    }
  }
  const parmsOf = (index: number): PdfDict | null => {
    const own = isArray(parms) ? parms.items[index] : parms;
    const value = isArray(parms) || index === 0 ? resolve(own) : null;
    return isDict(value) ? value : null;
  };
  return names.map((name, index) => ({ name, parms: parmsOf(index) }));
}

export function resolvePredictorParams(
  parms: PdfDict | null,
  label: string,
  resolve: (value: PdfValue | undefined) => PdfValue
): PredictorParams | null {
  if (!parms) return null;
  const number = (key: string, fallback: number): number => {
    const value = resolve(parms.entries.get(key));
    return typeof value === 'number' && Number.isInteger(value) ? value : fallback;
  };
  const predictor = number('Predictor', 1);
  if (predictor <= 1) return null;
  const params: PredictorParams = {
    predictor,
    colors: number('Colors', 1),
    bitsPerComponent: number('BitsPerComponent', DEFAULT_BITS_PER_COMPONENT),
    columns: number('Columns', 1),
  };
  const isPng = predictor >= PREDICTOR_PNG_MIN && predictor <= PREDICTOR_PNG_MAX;
  if (!isPng && predictor !== PREDICTOR_TIFF) {
    throw new PdfStructureError(`${label} uses predictor ${predictor}, which this reader cannot decode.`);
  }
  if (params.colors < 1 || params.colors > MAX_PREDICTOR_COLORS) {
    throw new PdfStructureError(`${label} has a predictor /Colors of ${params.colors}.`);
  }
  if (!PREDICTOR_BIT_DEPTHS.has(params.bitsPerComponent)) {
    throw new PdfStructureError(`${label} has a predictor /BitsPerComponent of ${params.bitsPerComponent}.`);
  }
  if (predictor === PREDICTOR_TIFF && params.bitsPerComponent !== 8 && params.bitsPerComponent !== 16) {
    throw new PdfStructureError(`${label} uses the TIFF predictor on ${params.bitsPerComponent}-bit samples, which this reader cannot decode.`);
  }
  if (params.columns < 1 || predictorRowBytes(params) > MAX_STREAM_INFLATE_BYTES) {
    throw new PdfStructureError(`${label} has a predictor /Columns of ${params.columns}.`);
  }
  return params;
}

export interface DecodeStreamStagesOptions {
  rawData: Buffer;
  label: string;
  stages: PdfFilterStage[];
  budget: InflateBudget;
  strict: boolean;
  resolve: (value: PdfValue | undefined) => PdfValue;
}

export function decodeStreamStages(options: DecodeStreamStagesOptions): Buffer | null {
  const { rawData, label, stages, budget, strict, resolve } = options;
  for (const stage of stages) {
    if (!DECODABLE_FILTERS.has(stage.name)) {
      if (!strict) return null;
      throw new PdfStructureError(`${label} uses the ${stage.name} filter, which this reader cannot decode.`);
    }
  }
  let data = rawData;
  // pdf.js Parser.makeFilter (src/core/parser.js, v6.3.289, lines 842-845): a stream with no data reads as empty,
  // whatever its filters.
  if (data.length === 0) return data;
  if (stages.length === 0) {
    budget.charge(data.length, label);
    return data;
  }
  for (const stage of stages) {
    if (ASCII_HEX_FILTERS.has(stage.name)) {
      data = decodeAsciiHex(data, label, budget);
    } else if (ASCII85_FILTERS.has(stage.name)) {
      data = decodeAscii85(data, label, budget);
    } else {
      data = inflatePdfFlate(data, { label, budget });
      let predictor: PredictorParams | null = null;
      try {
        predictor = resolvePredictorParams(stage.parms, label, resolve);
      } catch (err) {
        if (strict) throw err;
        return null;
      }
      if (predictor) data = undoPredictor(data, predictor, label);
    }
  }
  return data;
}

export interface FontObjectAccess {
  getEntry(num: number): { gen: number; source: string; start: number; end: number; hasStream: boolean } | undefined;
  resolve(value: PdfValue | undefined): PdfValue;
  resolveDict(value: PdfValue | undefined): PdfDict | null;
  streamDictOf(value: PdfValue | undefined): PdfDict | undefined;
}

export function readSimpleFontDictionary(
  access: FontObjectAccess,
  num: number,
  decoded: (value: PdfValue | undefined) => Buffer | null
): SimpleFontDictionary | null {
  const entry = access.getEntry(num);
  const dict = access.resolveDict({ kind: 'ref', num });
  const subtype = dict?.entries.get('Subtype');
  if (!entry || entry.hasStream || !dict || !isName(subtype) || !SIMPLE_FONT_SUBTYPES.has(subtype.value)) return null;
  const encodingValue = dict.entries.get('Encoding');
  const encodingDict = access.resolveDict(encodingValue);
  const encodingName = encodingDict ? access.resolve(encodingDict.entries.get('BaseEncoding')) : access.resolve(encodingValue);
  const differences = access.resolve(encodingDict?.entries.get('Differences'));
  const baseFont = access.resolve(dict.entries.get('BaseFont'));
  const firstChar = access.resolve(dict.entries.get('FirstChar'));
  const widths = access.resolve(dict.entries.get('Widths'));
  const resolvedWidths = isArray(widths) ? widths.items.slice(0, SIMPLE_FONT_CODES).map((item) => access.resolve(item)) : null;
  const diffItem = (item: PdfValue): number | string | null => {
    const value = access.resolve(item);
    if (typeof value === 'number') return Number.isInteger(value) ? value : null;
    return isName(value) ? value.value : null;
  };
  return {
    objectNumber: num,
    generation: entry.gen,
    subtype: subtype.value,
    text: entry.source.slice(entry.start, entry.end),
    hasToUnicode: dict.entries.has('ToUnicode'),
    baseFont: isName(baseFont) ? baseFont.value : null,
    encoding: isName(encodingName) ? encodingName.value : null,
    firstChar: typeof firstChar === 'number' && Number.isInteger(firstChar) ? firstChar : null,
    widths: resolvedWidths ? resolvedWidths.map((value) => (typeof value === 'number' ? value : null)) : null,
    differences: isArray(differences) ? differences.items.map(diffItem) : null,
    toUnicodeData: () => decoded(dict.entries.get('ToUnicode')),
  };
}

/** The program a font descriptor embeds: /FontFile2, /FontFile3 of subtype CIDFontType0C, or null for none or another. */
function fontProgramKind(
  access: FontObjectAccess,
  descriptor: PdfDict | null
): CompositeFontDictionary['program'] {
  if (descriptor?.entries.has('FontFile2')) return 'truetype';
  const fontFile3 = access.streamDictOf(descriptor?.entries.get('FontFile3'));
  return fontFile3 && isName(fontFile3.entries.get('Subtype'), 'CIDFontType0C') ? 'cid-cff' : null;
}

export function readCompositeFontDictionary(
  access: FontObjectAccess,
  num: number,
  decoded: (value: PdfValue | undefined) => Buffer | null,
  widthReader: CidWidthReader
): CompositeFontDictionary | null {
  const entry = access.getEntry(num);
  const dict = access.resolveDict({ kind: 'ref', num });
  if (!entry || entry.hasStream || !dict || !isName(dict.entries.get('Subtype'), 'Type0')) return null;
  const descendants = access.resolve(dict.entries.get('DescendantFonts'));
  const descendant = access.resolveDict(isArray(descendants) ? descendants.items[0] : undefined);
  const system = access.resolveDict(descendant?.entries.get('CIDSystemInfo'));
  const descriptor = access.resolveDict(descendant?.entries.get('FontDescriptor'));
  const encoding = access.resolve(dict.entries.get('Encoding'));
  const subtype = descendant?.entries.get('Subtype');
  const text = (key: string): string | null => {
    const value = access.resolve(system?.entries.get(key));
    return value !== null && typeof value === 'object' && value.kind === 'string' ? value.value : null;
  };
  const name = access.resolve(descendant?.entries.get('BaseFont'));
  const program = fontProgramKind(access, descriptor);
  return {
    objectNumber: num,
    generation: entry.gen,
    text: entry.source.slice(entry.start, entry.end),
    hasToUnicode: dict.entries.has('ToUnicode'),
    encoding: isName(encoding) ? encoding.value : null,
    descendant: isName(subtype) ? subtype.value : null,
    descendantName: isName(name) ? name.value : null,
    program,
    registry: text('Registry'),
    ordering: text('Ordering'),
    cidToGidMap: () => {
      const map = descendant?.entries.get('CIDToGIDMap');
      if (map === undefined || isName(access.resolve(map), 'Identity')) return 'identity';
      return decoded(map);
    },
    trueTypeProgram: () => decoded(descriptor?.entries.get('FontFile2')),
    cffProgram: () => (program === 'cid-cff' ? decoded(descriptor?.entries.get('FontFile3')) : null),
    toUnicodeData: () => decoded(dict.entries.get('ToUnicode')),
    cidWidths: (first, last) => widthReader.read(descendant?.entries.get('W'), first, last),
  };
}
