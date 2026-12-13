import { CadGeometryUnavailableError } from '../types';

/**
 * Clean-room ISO/IEC 8632-1 and ISO/IEC 8632-3 binary Computer Graphics Metafile (CGM) element framing,
 * indicator constants, and big-endian parameter encoders.
 *
 * Elements remain unpartitioned (`CGM_MAX_PARAMETER_BYTES = 0x7ffe`) so readers that do not handle
 * partitioned long-form headers stay compatible, strings are capped at 254 ASCII octets (single-octet
 * count), and out-of-range header, indicator, and 16-bit integer values fail closed.
 */

/** Element classes defined by ISO/IEC 8632-1 clause 8. */
export const CGM_CLASS = {
  delimiter: 0,
  metafileDescriptor: 1,
  pictureDescriptor: 2,
  control: 3,
  primitive: 4,
  attribute: 5,
} as const;

/** Element identifiers per class defined by ISO/IEC 8632-3 clause 8. */
export const CGM_ID = {
  beginMetafile: 1,
  endMetafile: 2,
  beginPicture: 3,
  beginPictureBody: 4,
  endPicture: 5,
  metafileVersion: 1,
  metafileDescription: 2,
  vdcType: 3,
  integerPrecision: 4,
  colourPrecision: 7,
  colourValueExtent: 10,
  metafileElementList: 11,
  colourMode: 2,
  lineWidthMode: 3,
  vdcExtent: 6,
  backgroundColour: 7,
  vdcIntegerPrecision: 1,
  polyline: 1,
  polygon: 7,
  polygonSet: 8,
  cellArray: 9,
  lineWidth: 3,
  lineColour: 4,
  lineCap: 37,
  lineJoin: 38,
  interiorStyle: 22,
  fillColour: 23,
} as const;

/** Line cap indicators defined by ISO/IEC 8632-1 clause 7.7.37. */
export const CGM_LINE_CAP_INDICATOR = {
  unspecified: 1,
  butt: 2,
  round: 3,
  projectingSquare: 4,
  triangle: 5,
} as const;

/** Dash cap indicators defined by ISO/IEC 8632-1 clause 7.7.37 (valid range 1..3). */
export const CGM_DASH_CAP_INDICATOR = {
  unspecified: 1,
  butt: 2,
  match: 3,
} as const;

/** Line join indicators defined by ISO/IEC 8632-1 clause 7.7.38. */
export const CGM_JOIN_INDICATOR = {
  unspecified: 1,
  mitre: 2,
  round: 3,
  bevel: 4,
} as const;

/** Polygon set edge-out flags defined by ISO/IEC 8632-1 clause 8.6.8. */
export const CGM_EDGE_FLAG = {
  invis: 0,
  vis: 1,
  closeInvis: 2,
  closeVis: 3,
} as const;

const SHORT_PARAM_LIMIT = 30;
const LONG_FORM_MARKER = 31;
const ELEMENT_CLASS_SHIFT = 12;
const ELEMENT_CLASS_MAX = 0x0f;
const ELEMENT_ID_SHIFT = 5;
const ELEMENT_ID_MAX = 0x7f;
/** Maximum unpartitioned long-form parameter payload (15-bit length without partition bit 15). */
export const CGM_MAX_PARAMETER_BYTES = 0x7ffe;
const SHORT_STRING_MAX_OCTETS = 254;
const SIGNED_INT16_MAX = 0x7fff;
const SIGNED_INT16_MIN = -0x8000;
export const POINT_BYTES = 4;
export const POLYGON_SET_VERTEX_BYTES = POINT_BYTES + 2;

/** Maximum vertices per single unpartitioned polyline, polygon, or polygon set element. */
export const CGM_MAX_POINTS = Math.floor(CGM_MAX_PARAMETER_BYTES / POINT_BYTES);
export const CGM_MAX_POLYGON_SET_VERTICES = Math.floor(CGM_MAX_PARAMETER_BYTES / POLYGON_SET_VERTEX_BYTES);

/** Validates and rounds a value into signed 16-bit metafile integer precision. */
export function cgmInt16(value: number, label = 'Coordinate'): number {
  const rounded = Math.round(value);
  if (!Number.isFinite(rounded) || rounded < SIGNED_INT16_MIN || rounded > SIGNED_INT16_MAX) {
    throw new CadGeometryUnavailableError(`${label} ${rounded} does not fit the 16-bit metafile range.`);
  }
  return rounded;
}

/** Encodes one binary CGM command (short or unpartitioned long form) padded to a 16-bit word boundary. */
export function cgmElement(elementClass: number, id: number, parameters: Buffer = Buffer.alloc(0)): Buffer {
  if (
    !Number.isInteger(elementClass) ||
    elementClass < 0 ||
    elementClass > ELEMENT_CLASS_MAX ||
    !Number.isInteger(id) ||
    id < 0 ||
    id > ELEMENT_ID_MAX
  ) {
    throw new CadGeometryUnavailableError(`CGM element header (${elementClass}, ${id}) is outside the 4-bit class / 7-bit id range.`);
  }
  const paramLen = parameters.length;
  if (paramLen > CGM_MAX_PARAMETER_BYTES) {
    throw new CadGeometryUnavailableError(
      `A CGM element of ${paramLen} octets is longer than the ${CGM_MAX_PARAMETER_BYTES} its length word holds without partitions.`
    );
  }
  const isLong = paramLen > SHORT_PARAM_LIMIT;
  const headerBytes = isLong ? 4 : 2;
  const paddedLen = paramLen + (paramLen & 1);
  const frame = Buffer.alloc(headerBytes + paddedLen);
  const commandWord =
    (elementClass << ELEMENT_CLASS_SHIFT) | (id << ELEMENT_ID_SHIFT) | (isLong ? LONG_FORM_MARKER : paramLen);
  frame.writeUInt16BE(commandWord, 0);
  if (isLong) {
    frame.writeUInt16BE(paramLen, 2);
  }
  parameters.copy(frame, headerBytes);
  return frame;
}

/** Encodes one or more signed 16-bit big-endian integers. */
export function cgmIntegers(...values: number[]): Buffer {
  const buf = Buffer.alloc(values.length * 2);
  for (let i = 0; i < values.length; i++) {
    buf.writeInt16BE(cgmInt16(values[i]), i * 2);
  }
  return buf;
}

/** Encodes a `LINE CAP` parameter list `(lineCap, dashCap)` enforcing ISO/IEC 8632-1 bounds. */
export function cgmLineCap(lineCap: number, dashCap: number = CGM_DASH_CAP_INDICATOR.match): Buffer {
  if (
    !Number.isInteger(lineCap) ||
    lineCap < CGM_LINE_CAP_INDICATOR.unspecified ||
    lineCap > CGM_LINE_CAP_INDICATOR.triangle
  ) {
    throw new CadGeometryUnavailableError(`CGM line cap indicator ${lineCap} is outside the valid range 1..5.`);
  }
  if (
    !Number.isInteger(dashCap) ||
    dashCap < CGM_DASH_CAP_INDICATOR.unspecified ||
    dashCap > CGM_DASH_CAP_INDICATOR.match
  ) {
    throw new CadGeometryUnavailableError(`CGM dash cap indicator ${dashCap} is outside the valid range 1..3.`);
  }
  return cgmIntegers(lineCap, dashCap);
}

/** Encodes a `LINE JOIN` parameter list enforcing ISO/IEC 8632-1 bounds. */
export function cgmLineJoin(join: number): Buffer {
  if (!Number.isInteger(join) || join < CGM_JOIN_INDICATOR.unspecified || join > CGM_JOIN_INDICATOR.bevel) {
    throw new CadGeometryUnavailableError(`CGM line join indicator ${join} is outside the valid range 1..4.`);
  }
  return cgmIntegers(join);
}

/** Encodes a short CGM ASCII string (1-octet length prefix capped at 254 octets, ISO/IEC 8632-3 clause 6.3.7). */
export function cgmString(text: string): Buffer {
  const sanitized = text.replace(/[^\x20-\x7e]/g, '?');
  const len = Math.min(sanitized.length, SHORT_STRING_MAX_OCTETS);
  const buf = Buffer.allocUnsafe(1 + len);
  buf[0] = len;
  for (let i = 0; i < len; i++) {
    buf[1 + i] = sanitized.charCodeAt(i);
  }
  return buf;
}

/** Encodes an 8-bit direct RGB colour triple. */
export function cgmColour(colour: { r: number; g: number; b: number }): Buffer {
  return Buffer.from([colour.r, colour.g, colour.b]);
}

/** Encodes a list of 2D VDC integer points (16-bit big-endian `(x, y)` pairs). */
export function cgmPoints(points: readonly { x: number; y: number }[]): Buffer {
  const buf = Buffer.alloc(points.length * POINT_BYTES);
  for (let i = 0; i < points.length; i++) {
    const offset = i * POINT_BYTES;
    buf.writeInt16BE(cgmInt16(points[i].x), offset);
    buf.writeInt16BE(cgmInt16(points[i].y), offset + 2);
  }
  return buf;
}

/** Encodes `POLYGON SET` rings as `(x, y, edgeOutFlag)` tuples per ISO/IEC 8632-1 clause 8.6.8. */
export function cgmPolygonSetPoints(rings: readonly (readonly { x: number; y: number }[])[]): Buffer {
  let totalVertices = 0;
  for (const ring of rings) totalVertices += ring.length;
  const buf = Buffer.alloc(totalVertices * POLYGON_SET_VERTEX_BYTES);
  let offset = 0;
  for (const ring of rings) {
    const lastIdx = ring.length - 1;
    for (let i = 0; i < ring.length; i++) {
      buf.writeInt16BE(cgmInt16(ring[i].x), offset);
      buf.writeInt16BE(cgmInt16(ring[i].y), offset + 2);
      buf.writeInt16BE(i === lastIdx ? CGM_EDGE_FLAG.closeVis : CGM_EDGE_FLAG.vis, offset + 4);
      offset += POLYGON_SET_VERTEX_BYTES;
    }
  }
  return buf;
}
