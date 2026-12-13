/*
 * Not part of the Rust source of github.com/monozukuri-ai/ezdwf (commit ec8548d0ca7fba4355d8611e0474afde2bc1c446, MIT License, Copyright (c) 2026 neka-nat):
 * the Rust decoder keeps a `Vec<W2dEntity>`, which is a list of objects here. The entities of a W2D stream are kept in typed arrays instead (entry 530 of
 * docs/policy-decisions.md): an entity is a record of 36 bytes plus its coordinates (4 floats for a line), where a list of `W2dEntity` objects is about 700
 * bytes for each entity (an object for the entity, one for its geometry, one for its source span, an array and two objects for each pair of points, and a
 * heap number for each coordinate). `at(index)` builds the `W2dEntity` of the Rust model when it is asked for, with the value the decoder would have kept.
 */
import type { W2dEntity, W2dGeometry, W2dPoint, W2dRendition, W2dSourceSpan } from './w2d-model';

const enum Kind {
  Line,
  Polyline,
  Polymarker,
  Polygon,
  PolyBezier,
  Polytriangle,
  TexturedPolytriangle,
  Circle,
  Ellipse,
  Text,
  TextWithBounds,
  /** A geometry kept as an object in the side table: gouraud points, contours and pictures. */
  Object,
}

/** The geometry kind of the point kinds above, by their `Kind` value. */
const POINT_KINDS = ['line', 'polyline', 'polymarker', 'polygon', 'poly_bezier', 'polytriangle', 'textured_polytriangle'] as const;
const KIND_OF_POINTS: Readonly<Record<string, Kind | undefined>> = {
  polyline: Kind.Polyline,
  polymarker: Kind.Polymarker,
  polygon: Kind.Polygon,
  poly_bezier: Kind.PolyBezier,
  polytriangle: Kind.Polytriangle,
  textured_polytriangle: Kind.TexturedPolytriangle,
};
const NO_VALUE = 0xffff_ffff;
const MAX_VALUE = NO_VALUE - 1;
/** Entities in a block of records: a block is 2.4 MB, so a growing store allocates blocks and never copies. */
const RECORD_SHIFT = 16;
const RECORDS_PER_BLOCK = 1 << RECORD_SHIFT;
const RECORD_MASK = RECORDS_PER_BLOCK - 1;
/** 64-bit floats in a block of coordinates (2 MB). The coordinates of one entity are in one block; an entity larger than a block gets a block of its own. */
const COORDINATES_PER_BLOCK = 1 << 18;
const CIRCLE_VALUES = 5;
const ELLIPSE_VALUES = 7;
const TEXT_BOUNDS_VALUES = 8;

/** The words of a record. */
const enum Field {
  /** The kind in the low 8 bits, the compression depth in the next 8 and the opcode label in the high 16. */
  Header,
  /** The index of the entity's rendition in the stream's list of renditions. */
  Rendition,
  /** The block of coordinates and the first coordinate of the entity in it (a pair for each point). */
  Block,
  Start,
  /** The number of points of a polyline, polygon, marker, bezier or triangle entity, or the index in the side table of a text or of an object geometry. */
  Count,
  SourceOffset,
  SourceLength,
  DecodedOffset,
  DecodedLength,
}
const WORDS = 9;
const KIND_MASK = 0xff;
const DEPTH_MASK = 0xff;
const DEPTH_SHIFT = 8;
const OPCODE_SHIFT = 16;
const BOUNDS_CORNERS = 4;

/** The entities of one W2D stream, in the order they were decoded, in typed arrays. */
export class W2dEntityStore implements Iterable<W2dEntity> {
  length = 0;
  private records: Uint32Array[] = [];
  private coordinateBlocks: Float64Array[] = [];
  private usedInLastBlock = 0;
  /** The renditions in order of first use; entities of one state share one entry, also when other states come between them. */
  private readonly renditions: W2dRendition[] = [];
  private readonly renditionIndex = new Map<W2dRendition, number>();
  private readonly opcodes: string[] = [];
  private readonly opcodeIndex = new Map<string, number>();
  private readonly objects: Array<W2dGeometry | string> = [];

  push(geometry: W2dGeometry, rendition: W2dRendition, source: W2dSourceSpan): void {
    const index = this.length;
    if ((index & RECORD_MASK) === 0) this.records.push(new Uint32Array(RECORDS_PER_BLOCK * WORDS));
    const block = this.records[index >>> RECORD_SHIFT];
    const base = (index & RECORD_MASK) * WORDS;
    const kind = this.storeGeometry(block, base, geometry);
    block[base + Field.Rendition] = this.renditionId(rendition);
    block[base + Field.SourceOffset] = checked(source.offset);
    block[base + Field.SourceLength] = checked(source.length);
    block[base + Field.DecodedOffset] = source.decodedOffset === null ? NO_VALUE : checked(source.decodedOffset);
    block[base + Field.DecodedLength] = source.decodedLength === null ? NO_VALUE : checked(source.decodedLength);
    block[base + Field.Header] = (kind | (source.compressionDepth << DEPTH_SHIFT) | (this.opcodeId(source.opcode) << OPCODE_SHIFT)) >>> 0;
    this.length = index + 1;
  }

  /** The bytes of the typed arrays the store holds (the renditions, opcode labels and the side table are not counted). */
  get byteLength(): number {
    return this.records.reduce((sum, block) => sum + block.byteLength, 0) + this.coordinateBlocks.reduce((sum, block) => sum + block.byteLength, 0);
  }

  /** Cuts the last blocks to what they hold, once the stream is decoded. */
  trim(): void {
    const lastRecords = this.records.length - 1;
    const used = (this.length - 1) & RECORD_MASK;
    if (lastRecords >= 0 && used + 1 < RECORDS_PER_BLOCK) this.records[lastRecords] = this.records[lastRecords].slice(0, (used + 1) * WORDS);
    const lastBlock = this.coordinateBlocks.length - 1;
    if (lastBlock >= 0 && this.usedInLastBlock < this.coordinateBlocks[lastBlock].length) {
      this.coordinateBlocks[lastBlock] = this.coordinateBlocks[lastBlock].slice(0, this.usedInLastBlock);
    }
  }

  /** The index of the rendition of entity `index` in the stream's list of renditions (`renditionAt` of that index). */
  renditionIdAt(index: number): number {
    return this.word(index, Field.Rendition);
  }

  renditionAt(index: number): W2dRendition {
    return this.renditions[this.word(index, Field.Rendition)];
  }

  sourceAt(index: number): W2dSourceSpan {
    const header = this.word(index, Field.Header);
    const decodedOffset = this.word(index, Field.DecodedOffset);
    const decodedLength = this.word(index, Field.DecodedLength);
    return {
      offset: this.word(index, Field.SourceOffset),
      length: this.word(index, Field.SourceLength),
      opcode: this.opcodes[header >>> OPCODE_SHIFT],
      decodedOffset: decodedOffset === NO_VALUE ? null : decodedOffset,
      decodedLength: decodedLength === NO_VALUE ? null : decodedLength,
      compressionDepth: (header >>> DEPTH_SHIFT) & DEPTH_MASK,
    };
  }

  /** The geometry of entity `index`, as the decoder built it. */
  geometryAt(index: number): W2dGeometry {
    const kind = (this.word(index, Field.Header) & KIND_MASK) as Kind;
    const count = this.word(index, Field.Count);
    const c = this.coordinateBlocks[this.word(index, Field.Block)];
    const start = this.word(index, Field.Start);
    switch (kind) {
      case Kind.Line:
        return { kind: 'line', start: { x: c[start], y: c[start + 1] }, end: { x: c[start + 2], y: c[start + 3] } };
      case Kind.Circle:
        return { kind: 'circle', center: { x: c[start], y: c[start + 1] }, radius: c[start + 2], startAngle: c[start + 3], endAngle: c[start + 4] };
      case Kind.Ellipse:
        return {
          kind: 'ellipse',
          center: { x: c[start], y: c[start + 1] },
          major: c[start + 2],
          minor: c[start + 3],
          startAngle: c[start + 4],
          endAngle: c[start + 5],
          tilt: c[start + 6],
        };
      case Kind.Text:
        return { kind: 'text', position: { x: c[start], y: c[start + 1] }, text: this.objects[count] as string, bounds: null };
      case Kind.TextWithBounds:
        return {
          kind: 'text',
          position: { x: c[start], y: c[start + 1] },
          text: this.objects[count] as string,
          bounds: [pointAt(c, start + 2), pointAt(c, start + 4), pointAt(c, start + 6), pointAt(c, start + 8)],
        };
      case Kind.Object:
        return this.objects[count] as W2dGeometry;
      default: {
        const points: W2dPoint[] = new Array(count);
        for (let point = 0; point < count; point += 1) points[point] = pointAt(c, start + 2 * point);
        return { kind: POINT_KINDS[kind] as 'polyline', points };
      }
    }
  }

  /**
   * The points of a line, polyline, marker, polygon, bezier or triangle entity through the affine transform `t` (`x' = a*x + (c*y + e)`, `y' = b*x + (d*y + f)`,
   * the arithmetic of `transformPoint`), with the geometry kind they belong to; null for the other kinds. It skips the objects of `geometryAt`.
   */
  transformedPointsAt(index: number, t: { a: number; b: number; c: number; d: number; e: number; f: number }): { kind: (typeof POINT_KINDS)[number]; points: Array<{ x: number; y: number }> } | null {
    const kind = (this.word(index, Field.Header) & KIND_MASK) as Kind;
    if (kind > Kind.TexturedPolytriangle) return null;
    const c = this.coordinateBlocks[this.word(index, Field.Block)];
    const start = this.word(index, Field.Start);
    const count = kind === Kind.Line ? 2 : this.word(index, Field.Count);
    const points: Array<{ x: number; y: number }> = new Array(count);
    for (let point = 0; point < count; point += 1) {
      const x = c[start + 2 * point];
      const y = c[start + 2 * point + 1];
      points[point] = { x: t.a * x + (t.c * y + t.e), y: t.b * x + (t.d * y + t.f) };
    }
    return { kind: POINT_KINDS[kind as number] as (typeof POINT_KINDS)[number], points };
  }

  at(index: number): W2dEntity | undefined {
    if (!Number.isInteger(index) || index < 0 || index >= this.length) return undefined;
    return { geometry: this.geometryAt(index), rendition: this.renditionAt(index), source: this.sourceAt(index) };
  }

  *[Symbol.iterator](): Iterator<W2dEntity> {
    for (let index = 0; index < this.length; index += 1) yield this.at(index) as W2dEntity;
  }

  map<T>(visit: (entity: W2dEntity, index: number) => T): T[] {
    const out: T[] = new Array(this.length);
    for (let index = 0; index < this.length; index += 1) out[index] = visit(this.at(index) as W2dEntity, index);
    return out;
  }

  /** The smallest box around every point of the entities (a circle by its radius, an ellipse by its larger axis), or null for none. */
  logicalBounds(): [number, number, number, number] | null {
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    let any = false;
    const include = (x: number, y: number): void => {
      any = true;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    };
    for (let index = 0; index < this.length; index += 1) {
      const kind = (this.word(index, Field.Header) & KIND_MASK) as Kind;
      const c = this.coordinateBlocks[this.word(index, Field.Block)];
      const start = this.word(index, Field.Start);
      switch (kind) {
        case Kind.Line:
          include(c[start], c[start + 1]);
          include(c[start + 2], c[start + 3]);
          break;
        case Kind.Circle: {
          const radius = Math.abs(c[start + 2]);
          include(c[start] - radius, c[start + 1] - radius);
          include(c[start] + radius, c[start + 1] + radius);
          break;
        }
        case Kind.Ellipse: {
          const radius = Math.max(Math.abs(c[start + 2]), Math.abs(c[start + 3]));
          include(c[start] - radius, c[start + 1] - radius);
          include(c[start] + radius, c[start + 1] + radius);
          break;
        }
        case Kind.Text:
          include(c[start], c[start + 1]);
          break;
        case Kind.TextWithBounds:
          for (let at = 0; at <= 2 * BOUNDS_CORNERS; at += 2) include(c[start + at], c[start + at + 1]);
          break;
        case Kind.Object:
          includeObject(this.objects[this.word(index, Field.Count)] as W2dGeometry, include);
          break;
        default:
          for (let at = 0, end = 2 * this.word(index, Field.Count); at < end; at += 2) include(c[start + at], c[start + at + 1]);
      }
    }
    return any ? [minX, minY, maxX, maxY] : null;
  }

  private word(index: number, field: Field): number {
    return this.records[index >>> RECORD_SHIFT][(index & RECORD_MASK) * WORDS + field];
  }

  /** Room for `count` coordinates in the last block (a new block when they do not fit); returns the block and where the first one goes. */
  private reserveCoordinates(count: number): { block: number; start: number } {
    const last = this.coordinateBlocks.length - 1;
    if (last >= 0 && this.usedInLastBlock + count <= this.coordinateBlocks[last].length) {
      const start = this.usedInLastBlock;
      this.usedInLastBlock += count;
      return { block: last, start };
    }
    // A block that stays partly empty is cut to what it holds, so that it is not kept at its full size.
    if (last >= 0 && this.usedInLastBlock < this.coordinateBlocks[last].length) {
      this.coordinateBlocks[last] = this.coordinateBlocks[last].slice(0, this.usedInLastBlock);
    }
    this.coordinateBlocks.push(new Float64Array(Math.max(count, COORDINATES_PER_BLOCK)));
    this.usedInLastBlock = count;
    return { block: last + 1, start: 0 };
  }

  private storeGeometry(records: Uint32Array, base: number, geometry: W2dGeometry): Kind {
    const place = (count: number): { c: Float64Array; start: number } => {
      const { block, start } = this.reserveCoordinates(count);
      records[base + Field.Block] = block;
      records[base + Field.Start] = start;
      return { c: this.coordinateBlocks[block], start };
    };
    switch (geometry.kind) {
      case 'line': {
        const { c, start } = place(4);
        c[start] = geometry.start.x;
        c[start + 1] = geometry.start.y;
        c[start + 2] = geometry.end.x;
        c[start + 3] = geometry.end.y;
        return Kind.Line;
      }
      case 'circle': {
        const { c, start } = place(CIRCLE_VALUES);
        c[start] = geometry.center.x;
        c[start + 1] = geometry.center.y;
        c[start + 2] = geometry.radius;
        c[start + 3] = geometry.startAngle;
        c[start + 4] = geometry.endAngle;
        return Kind.Circle;
      }
      case 'ellipse': {
        const { c, start } = place(ELLIPSE_VALUES);
        c[start] = geometry.center.x;
        c[start + 1] = geometry.center.y;
        c[start + 2] = geometry.major;
        c[start + 3] = geometry.minor;
        c[start + 4] = geometry.startAngle;
        c[start + 5] = geometry.endAngle;
        c[start + 6] = geometry.tilt;
        return Kind.Ellipse;
      }
      case 'text': {
        const bounds = geometry.bounds;
        const { c, start } = place(bounds === null ? 2 : 2 + TEXT_BOUNDS_VALUES);
        c[start] = geometry.position.x;
        c[start + 1] = geometry.position.y;
        if (bounds !== null) {
          for (let corner = 0; corner < BOUNDS_CORNERS; corner += 1) {
            c[start + 2 + 2 * corner] = bounds[corner].x;
            c[start + 3 + 2 * corner] = bounds[corner].y;
          }
        }
        records[base + Field.Count] = this.addObject(geometry.text);
        return bounds === null ? Kind.Text : Kind.TextWithBounds;
      }
      case 'gouraud_polyline':
      case 'gouraud_polytriangle':
      case 'contour_set':
      case 'image':
        records[base + Field.Block] = 0;
        records[base + Field.Start] = 0;
        records[base + Field.Count] = this.addObject(geometry);
        return Kind.Object;
      default: {
        const points = geometry.points;
        const { c, start } = place(2 * points.length);
        for (let point = 0; point < points.length; point += 1) {
          c[start + 2 * point] = points[point].x;
          c[start + 2 * point + 1] = points[point].y;
        }
        records[base + Field.Count] = points.length;
        return KIND_OF_POINTS[geometry.kind] as Kind;
      }
    }
  }

  private addObject(value: W2dGeometry | string): number {
    this.objects.push(value);
    return this.objects.length - 1;
  }

  private renditionId(rendition: W2dRendition): number {
    const last = this.renditions.length - 1;
    if (last >= 0 && this.renditions[last] === rendition) return last;
    let id = this.renditionIndex.get(rendition);
    if (id === undefined) {
      id = this.renditions.push(rendition) - 1;
      this.renditionIndex.set(rendition, id);
    }
    return id;
  }

  private opcodeId(opcode: string): number {
    let id = this.opcodeIndex.get(opcode);
    if (id === undefined) {
      id = this.opcodes.length;
      this.opcodes.push(opcode);
      this.opcodeIndex.set(opcode, id);
    }
    return id;
  }
}

function pointAt(c: Float64Array, at: number): W2dPoint {
  return { x: c[at], y: c[at + 1] };
}

function includeObject(geometry: W2dGeometry, include: (x: number, y: number) => void): void {
  switch (geometry.kind) {
    case 'gouraud_polyline':
    case 'gouraud_polytriangle':
      for (const colored of geometry.points) include(colored.point.x, colored.point.y);
      break;
    case 'contour_set':
      for (const contour of geometry.contours) for (const point of contour) include(point.x, point.y);
      break;
    case 'image':
      include(geometry.image.min.x, geometry.image.min.y);
      include(geometry.image.max.x, geometry.image.max.y);
      break;
    default:
      break;
  }
}

function checked(value: number): number {
  if (!Number.isInteger(value) || value < 0 || value > MAX_VALUE) throw new RangeError(`W2D source position ${value} does not fit 32 bits`);
  return value;
}
