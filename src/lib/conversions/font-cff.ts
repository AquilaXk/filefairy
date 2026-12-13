import {
  CffFormatError,
  CffCharStringError,
  CFF_MAX_STACK_DEPTH,
  CFF_MAX_SUBR_DEPTH,
  CFF_MAX_STEPS_PER_GLYPH,
  CFF_MAX_SEGMENTS_PER_GLYPH,
  CFF_MAX_TABLE_BYTES,
  MAX_FONT_DICTS,
  MAX_GLYPHS,
  TRANSIENT_ARRAY_SIZE,
  SUPPORTED_MAJOR_VERSION,
  HEADER_MIN_BYTES,
  INDEX_MIN_OFFSET_SIZE,
  INDEX_MAX_OFFSET_SIZE,
  FIXED_16_16_DIVISOR,
  BYTE_RANGE,
  OPERAND_INT16,
  OPERAND_ONE_BYTE_FIRST,
  BITS_PER_BYTE,
  ROS_OPERANDS,
  CHARSET_ISO_ADOBE,
  CHARSTRING_TYPE_2,
  OP_CHARSET,
  OP_CHARSTRINGS,
  OP_CHARSTRING_TYPE,
  OP_ROS,
  OP_FD_ARRAY,
  OP_FD_SELECT,
  cffFontBudgets,
  readIndex,
  indexEntry,
  decodeSharedOperand,
  parseDict,
  dictInteger,
  dictMatrix,
  composeMatrices,
  readCharset,
  readFdSelect,
  subrBias,
  readPrivate,
  privateReference,
  type CffPoint,
  type CffSegment,
  type CffContour,
  type CffMatrix,
  type CffGlyph,
  type CffIndex,
  type DictMap,
  type PrivateData,
} from './font-cff-tables';

export {
  CffFormatError,
  CffCharStringError,
  CFF_MAX_STACK_DEPTH,
  CFF_MAX_SUBR_DEPTH,
  CFF_MAX_STEPS_PER_GLYPH,
  CFF_BASE_STEPS_PER_FONT,
  CFF_STEPS_PER_TABLE_BYTE,
  CFF_BASE_SEGMENTS_PER_FONT,
  CFF_SEGMENTS_PER_TABLE_BYTE,
  CFF_ABSOLUTE_MAX_STEPS_PER_FONT,
  CFF_ABSOLUTE_MAX_SEGMENTS_PER_FONT,
  CFF_MAX_SEGMENTS_PER_GLYPH,
  CFF_MAX_TABLE_BYTES,
  cffFontBudgets,
  type CffPoint,
  type CffSegment,
  type CffContour,
  type CffMatrix,
  type CffGlyph,
} from './font-cff-tables';

// ---------------------------------------------------------------------------
// Type 2 charstring operators
// ---------------------------------------------------------------------------

const CS_HSTEM = 1;
const CS_VSTEM = 3;
const CS_VMOVETO = 4;
const CS_RLINETO = 5;
const CS_HLINETO = 6;
const CS_VLINETO = 7;
const CS_RRCURVETO = 8;
const CS_CALLSUBR = 10;
const CS_RETURN = 11;
const CS_ESCAPE = 12;
const CS_ENDCHAR = 14;
const CS_HSTEMHM = 18;
const CS_HINTMASK = 19;
const CS_CNTRMASK = 20;
const CS_RMOVETO = 21;
const CS_HMOVETO = 22;
const CS_VSTEMHM = 23;
const CS_RCURVELINE = 24;
const CS_RLINECURVE = 25;
const CS_VVCURVETO = 26;
const CS_HHCURVETO = 27;
const CS_CALLGSUBR = 29;
const CS_VHCURVETO = 30;
const CS_HVCURVETO = 31;

const CS_ESC_DOTSECTION = 0;
const CS_ESC_AND = 3;
const CS_ESC_OR = 4;
const CS_ESC_NOT = 5;
const CS_ESC_ABS = 9;
const CS_ESC_ADD = 10;
const CS_ESC_SUB = 11;
const CS_ESC_DIV = 12;
const CS_ESC_NEG = 14;
const CS_ESC_EQ = 15;
const CS_ESC_DROP = 18;
const CS_ESC_PUT = 20;
const CS_ESC_GET = 21;
const CS_ESC_IFELSE = 22;
const CS_ESC_RANDOM = 23;
const CS_ESC_MUL = 24;
const CS_ESC_SQRT = 26;
const CS_ESC_DUP = 27;
const CS_ESC_EXCH = 28;
const CS_ESC_INDEX = 29;
const CS_ESC_ROLL = 30;
const CS_ESC_HFLEX = 34;
const CS_ESC_FLEX = 35;
const CS_ESC_HFLEX1 = 36;
const CS_ESC_FLEX1 = 37;

const SEAC_ARGUMENTS = 4;
const ARGS_PER_LINE = 2;
const ARGS_PER_CURVE = 6;
const ARGS_PER_COMPACT_CURVE = 4;
const MIN_ARGS_CURVE_LINE = ARGS_PER_CURVE + ARGS_PER_LINE;
const FLEX_ARGS = 13;
const HFLEX_ARGS = 7;
const HFLEX1_ARGS = 9;
const FLEX1_ARGS = 11;
const STEM_ARGS = 2;
const SEAC_CHAR_CODE_LIMIT = BYTE_RANGE;

/**
 * Standard SIDs of the glyphs StandardEncoding assigns to codes 161-251 (CFF Appendix B).
 * Codes 32-126 map to SID = code - 31. Zero means the code is unassigned.
 */
const STANDARD_ENCODING_HIGH_SIDS: ReadonlyMap<number, number> = new Map<number, number>([
  [161, 96], [162, 97], [163, 98], [164, 99], [165, 100], [166, 101], [167, 102], [168, 103],
  [169, 104], [170, 105], [171, 106], [172, 107], [173, 108], [174, 109], [175, 110],
  [177, 111], [178, 112], [179, 113], [180, 114],
  [182, 115], [183, 116], [184, 117], [185, 118], [186, 119], [187, 120], [188, 121], [189, 122],
  [191, 123],
  [193, 124], [194, 125], [195, 126], [196, 127], [197, 128], [198, 129], [199, 130], [200, 131],
  [202, 132], [203, 133],
  [205, 134], [206, 135], [207, 136], [208, 137],
  [225, 138], [227, 139],
  [232, 140], [233, 141], [234, 142], [235, 143],
  [241, 144], [245, 145],
  [248, 146], [249, 147], [250, 148], [251, 149],
]);
const STANDARD_ASCII_FIRST = 32;
const STANDARD_ASCII_LAST = 126;
const STANDARD_ASCII_SID_OFFSET = 31;


// ---------------------------------------------------------------------------
// Font
// ---------------------------------------------------------------------------

interface FontDictInfo {
  privateData: PrivateData;
  matrix: CffMatrix | null;
}

const EMPTY_PRIVATE: PrivateData = { defaultWidthX: 0, nominalWidthX: 0, subrs: null, subrBias: 0 };

function standardEncodingSid(code: number): number {
  if (code >= STANDARD_ASCII_FIRST && code <= STANDARD_ASCII_LAST) {
    return code - STANDARD_ASCII_SID_OFFSET;
  }
  return STANDARD_ENCODING_HIGH_SIDS.get(code) ?? 0;
}

interface StackState {
  stack: number[];
  steps: number;
  nStems: number;
  haveWidth: boolean;
  widthDelta: number | null;
  x: number;
  y: number;
  contours: CffContour[];
  current: CffContour | null;
  segmentCount: number;
  transient: number[];
}

interface Frame {
  ip: number;
  end: number;
}

interface RunResult {
  width: number;
  contours: CffContour[];
}

function createStackState(): StackState {
  return {
    stack: [],
    steps: 0,
    nStems: 0,
    haveWidth: false,
    widthDelta: null,
    x: 0,
    y: 0,
    contours: [],
    current: null,
    segmentCount: 0,
    transient: new Array<number>(TRANSIENT_ARRAY_SIZE).fill(0),
  };
}

function translatePoint(pt: CffPoint, dx: number, dy: number): CffPoint {
  return { x: pt.x + dx, y: pt.y + dy };
}

function translateSegment(segment: CffSegment, dx: number, dy: number): CffSegment {
  if (segment.kind === 'line') return { kind: 'line', to: translatePoint(segment.to, dx, dy) };
  return {
    kind: 'curve',
    c1: translatePoint(segment.c1, dx, dy),
    c2: translatePoint(segment.c2, dx, dy),
    to: translatePoint(segment.to, dx, dy),
  };
}

function translateContour(contour: CffContour, dx: number, dy: number): CffContour {
  return {
    start: translatePoint(contour.start, dx, dy),
    segments: contour.segments.map((segment) => translateSegment(segment, dx, dy)),
  };
}

interface CffFontInit {
  data: Buffer;
  charStrings: CffIndex;
  globalSubrs: CffIndex;
  fontDicts: FontDictInfo[];
  fdSelect: Uint8Array | null;
  charset: Uint16Array | null;
  isCidKeyed: boolean;
}

export class CffFont {
  readonly numGlyphs: number;
  readonly isCidKeyed: boolean;
  /** SID (name-keyed) or CID (CID-keyed) per glyph; null for the predefined Expert charsets. */
  readonly charset: Uint16Array | null;

  private readonly data: Buffer;
  private readonly charStrings: CffIndex;
  private readonly globalSubrs: CffIndex;
  private readonly fontDicts: FontDictInfo[];
  private readonly fdSelect: Uint8Array | null;
  private fontSteps = 0;
  private fontSegments = 0;
  private readonly stepBudget: number;
  private readonly segmentBudget: number;
  private sidToGlyph: Map<number, number> | null = null;

  constructor(init: CffFontInit) {
    this.data = init.data;
    this.charStrings = init.charStrings;
    this.globalSubrs = init.globalSubrs;
    this.fontDicts = init.fontDicts;
    this.fdSelect = init.fdSelect;
    this.numGlyphs = init.charStrings.count;
    this.charset = init.charset;
    this.isCidKeyed = init.isCidKeyed;
    const budgets = cffFontBudgets(init.data.length);
    this.stepBudget = budgets.steps;
    this.segmentBudget = budgets.segments;
  }

  /** Interpreter steps spent so far across all glyphs interpreted by this instance. */
  get stepsExecuted(): number {
    return this.fontSteps;
  }

  /**
   * Interprets one glyph. The font-wide step and segment budgets accumulate over every call on this
   * instance, so callers should convert and release glyphs one at a time instead of keeping them all.
   */
  glyph(glyphId: number): CffGlyph {
    if (!Number.isInteger(glyphId) || glyphId < 0 || glyphId >= this.numGlyphs) {
      throw new CffCharStringError(`CFF glyph ${glyphId} is outside 0..${this.numGlyphs - 1}.`);
    }
    try {
      const result = this.run(glyphId, true);
      return {
        glyphId,
        width: result.width,
        contours: result.contours,
        matrix: this.fontDictFor(glyphId).matrix,
      };
    } catch (error) {
      if (error instanceof RangeError) {
        throw new CffCharStringError(`CFF glyph ${glyphId} reads outside the table.`);
      }
      throw error;
    }
  }

  private fontDictFor(glyphId: number): FontDictInfo {
    const index = this.fdSelect === null ? 0 : this.fdSelect[glyphId];
    return this.fontDicts[index];
  }

  private glyphForStandardCode(code: number): number {
    if (this.isCidKeyed || this.charset === null) {
      throw new CffCharStringError('CFF seac needs a name-keyed font with an explicit or ISOAdobe charset.');
    }
    const sid = standardEncodingSid(code);
    if (sid === 0) throw new CffCharStringError(`CFF seac character code ${code} is not in StandardEncoding.`);
    if (this.sidToGlyph === null) {
      this.sidToGlyph = new Map();
      for (let g = this.charset.length - 1; g >= 0; g--) this.sidToGlyph.set(this.charset[g], g);
    }
    const glyphId = this.sidToGlyph.get(sid);
    if (glyphId === undefined) {
      throw new CffCharStringError(`CFF seac component with SID ${sid} is not in the font.`);
    }
    return glyphId;
  }

  private tick(state: StackState): void {
    state.steps++;
    this.fontSteps++;
    if (state.steps > CFF_MAX_STEPS_PER_GLYPH) {
      throw new CffCharStringError(`CFF charstring exceeds ${CFF_MAX_STEPS_PER_GLYPH} steps.`);
    }
    if (this.fontSteps > this.stepBudget) {
      throw new CffCharStringError(`CFF font exceeds the budget of ${this.stepBudget} charstring steps.`);
    }
  }

  private run(glyphId: number, allowSeac: boolean): RunResult {
    const privateData = this.fontDictFor(glyphId).privateData;
    const state = createStackState();
    const entry = indexEntry(this.data, this.charStrings, glyphId);
    const frames: Frame[] = [{ ip: entry.start, end: entry.end }];

    for (;;) {
      const frame = frames.at(-1) as Frame;
      this.requireByte(frame, frames.length, glyphId);
      this.tick(state);
      const b0 = this.data[frame.ip++];
      if (b0 >= OPERAND_ONE_BYTE_FIRST || b0 === OPERAND_INT16) {
        this.pushNumber(state, frame, b0);
      } else if (b0 === CS_ENDCHAR) {
        return this.endChar(state, glyphId, allowSeac, privateData);
      } else {
        this.executeOperator(b0, state, frames, privateData, glyphId);
      }
    }
  }

  private requireByte(frame: Frame, depth: number, glyphId: number): void {
    if (frame.ip < frame.end) return;
    const [place, missing] = depth > 1 ? ['subroutine', 'return'] : ['charstring', 'endchar'];
    throw new CffCharStringError(`CFF glyph ${glyphId} runs off the end of its ${place} without ${missing}.`);
  }

  /** Executes one non-operand, non-endchar operator that begins at the last byte consumed from the top frame. */
  private executeOperator(
    b0: number,
    state: StackState,
    frames: Frame[],
    privateData: PrivateData,
    glyphId: number
  ): void {
    const frame = frames.at(-1) as Frame;
    switch (b0) {
      case CS_HSTEM:
      case CS_VSTEM:
      case CS_HSTEMHM:
      case CS_VSTEMHM:
        this.stemHints(state, glyphId);
        return;
      case CS_HINTMASK:
      case CS_CNTRMASK:
        this.hintMask(state, frame, glyphId);
        return;
      case CS_CALLSUBR:
        this.callSubroutine(state, frames, glyphId, privateData.subrs, privateData.subrBias);
        return;
      case CS_CALLGSUBR:
        this.callSubroutine(state, frames, glyphId, this.globalSubrs, subrBias(this.globalSubrs.count));
        return;
      case CS_RETURN:
        if (frames.length === 1) {
          throw new CffCharStringError(`CFF glyph ${glyphId} executes return outside a subroutine.`);
        }
        frames.pop();
        return;
      case CS_ESCAPE:
        if (frame.ip >= frame.end) {
          throw new CffCharStringError(`CFF glyph ${glyphId} ends inside an escape operator.`);
        }
        this.escapeOperator(state, glyphId, this.data[frame.ip++]);
        return;
      default:
        if (!this.pathOperator(b0, state, glyphId)) {
          throw new CffCharStringError(`CFF glyph ${glyphId} uses the reserved operator ${b0}.`);
        }
    }
  }

  private hintMask(state: StackState, frame: Frame, glyphId: number): void {
    this.stemHints(state, glyphId, true);
    const maskBytes = Math.ceil(state.nStems / BITS_PER_BYTE);
    if (frame.ip + maskBytes > frame.end) {
      throw new CffCharStringError(`CFF glyph ${glyphId} has a hint mask that runs past its charstring.`);
    }
    frame.ip += maskBytes;
  }

  private callSubroutine(
    state: StackState,
    frames: Frame[],
    glyphId: number,
    subrs: CffIndex | null,
    bias: number
  ): void {
    const selector = this.popNumber(state, glyphId);
    if (subrs === null || !Number.isInteger(selector)) {
      throw new CffCharStringError(`CFF glyph ${glyphId} calls a subroutine that does not exist.`);
    }
    const subrIndex = selector + bias;
    if (subrIndex < 0 || subrIndex >= subrs.count) {
      throw new CffCharStringError(`CFF glyph ${glyphId} calls subroutine ${subrIndex} of ${subrs.count}.`);
    }
    if (frames.length > CFF_MAX_SUBR_DEPTH) {
      throw new CffCharStringError(`CFF glyph ${glyphId} nests subroutines deeper than ${CFF_MAX_SUBR_DEPTH}.`);
    }
    const subr = indexEntry(this.data, subrs, subrIndex);
    frames.push({ ip: subr.start, end: subr.end });
  }

  /** Executes a moveto, lineto or curveto operator. Returns false when `b0` is none of them. */
  private pathOperator(b0: number, state: StackState, glyphId: number): boolean {
    switch (b0) {
      case CS_RMOVETO:
        this.moveTo(state, glyphId, 2, (a) => [a[0], a[1]]);
        return true;
      case CS_HMOVETO:
        this.moveTo(state, glyphId, 1, (a) => [a[0], 0]);
        return true;
      case CS_VMOVETO:
        this.moveTo(state, glyphId, 1, (a) => [0, a[0]]);
        return true;
      case CS_RLINETO:
        this.rlineto(state, glyphId);
        return true;
      case CS_HLINETO:
      case CS_VLINETO:
        this.hvlineto(state, glyphId, b0 === CS_HLINETO);
        return true;
      case CS_RRCURVETO:
        this.rrcurveto(state, glyphId);
        return true;
      case CS_RCURVELINE:
        this.rcurveline(state, glyphId);
        return true;
      case CS_RLINECURVE:
        this.rlinecurve(state, glyphId);
        return true;
      case CS_HHCURVETO:
      case CS_VVCURVETO:
        this.hhvvcurveto(state, glyphId, b0 === CS_HHCURVETO);
        return true;
      case CS_HVCURVETO:
      case CS_VHCURVETO:
        this.hvvhcurveto(state, glyphId, b0 === CS_HVCURVETO);
        return true;
      default:
        return false;
    }
  }

  private pushNumber(state: StackState, frame: Frame, b0: number): void {
    const fail = (message: string): Error => new CffCharStringError(`CFF charstring ${message}`);
    const shared = decodeSharedOperand(this.data, b0, frame.ip, frame.end, fail);
    if (shared !== null) {
      frame.ip = shared.next;
      this.push(state, shared.value);
      return;
    }
    // The only remaining operand form is the 16.16 fixed-point number introduced by byte 255.
    if (frame.ip + 4 > frame.end) throw fail('ends inside a 16.16 operand.');
    this.push(state, this.data.readInt32BE(frame.ip) / FIXED_16_16_DIVISOR);
    frame.ip += 4;
  }

  private push(state: StackState, value: number): void {
    if (state.stack.length >= CFF_MAX_STACK_DEPTH) {
      throw new CffCharStringError(`CFF charstring pushes past the stack limit of ${CFF_MAX_STACK_DEPTH}.`);
    }
    state.stack.push(value);
  }

  private popNumber(state: StackState, glyphId: number): number {
    const value = state.stack.pop();
    if (value === undefined) {
      throw new CffCharStringError(`CFF glyph ${glyphId} pops from an empty stack.`);
    }
    return value;
  }

  /**
   * Consumes the optional leading width of the first stack-clearing operator. `counts` lists the
   * argument counts the operator accepts without a width; with a width the count is one more.
   */
  private takeWidth(state: StackState, glyphId: number, counts: readonly number[], name: string): void {
    const stack = state.stack;
    if (!state.haveWidth) {
      state.haveWidth = true;
      if (counts.some((count) => stack.length === count + 1)) {
        state.widthDelta = stack.shift() as number;
      }
    }
    if (!counts.includes(stack.length)) {
      throw new CffCharStringError(`CFF glyph ${glyphId} gives ${name} ${stack.length} arguments.`);
    }
  }

  private stemHints(state: StackState, glyphId: number, allowEmpty = false): void {
    const stack = state.stack;
    if (!state.haveWidth) {
      state.haveWidth = true;
      if (stack.length % STEM_ARGS === 1) state.widthDelta = stack.shift() as number;
    }
    if (stack.length % STEM_ARGS !== 0 || (stack.length === 0 && !allowEmpty)) {
      throw new CffCharStringError(`CFF glyph ${glyphId} gives a stem operator ${stack.length} arguments.`);
    }
    state.nStems += stack.length / STEM_ARGS;
    stack.length = 0;
  }

  private startContour(state: StackState, glyphId: number): void {
    this.closeContour(state);
    if (state.contours.length >= CFF_MAX_SEGMENTS_PER_GLYPH) {
      throw new CffCharStringError(`CFF glyph ${glyphId} has too many subpaths.`);
    }
    state.current = { start: { x: state.x, y: state.y }, segments: [] };
  }

  private closeContour(state: StackState): void {
    if (state.current !== null && state.current.segments.length > 0) {
      state.contours.push(state.current);
    }
    state.current = null;
  }

  private moveTo(
    state: StackState,
    glyphId: number,
    argCount: number,
    delta: (args: number[]) => [number, number]
  ): void {
    this.takeWidth(state, glyphId, [argCount], 'a moveto operator');
    const [dx, dy] = delta(state.stack);
    state.stack.length = 0;
    state.x += dx;
    state.y += dy;
    this.startContour(state, glyphId);
  }

  private requireContour(state: StackState, glyphId: number): CffContour {
    if (state.current === null) {
      throw new CffCharStringError(`CFF glyph ${glyphId} draws before its first moveto.`);
    }
    return state.current;
  }

  private addLine(state: StackState, glyphId: number, dx: number, dy: number): void {
    const contour = this.requireContour(state, glyphId);
    this.countSegment(state, glyphId);
    state.x += dx;
    state.y += dy;
    contour.segments.push({ kind: 'line', to: { x: state.x, y: state.y } });
  }

  private addCurve(
    state: StackState,
    glyphId: number,
    d: readonly [number, number, number, number, number, number]
  ): void {
    const contour = this.requireContour(state, glyphId);
    this.countSegment(state, glyphId);
    const c1 = { x: state.x + d[0], y: state.y + d[1] };
    const c2 = { x: c1.x + d[2], y: c1.y + d[3] };
    const to = { x: c2.x + d[4], y: c2.y + d[5] };
    state.x = to.x;
    state.y = to.y;
    contour.segments.push({ kind: 'curve', c1, c2, to });
  }

  private countSegment(state: StackState, glyphId: number): void {
    state.segmentCount++;
    if (state.segmentCount > CFF_MAX_SEGMENTS_PER_GLYPH) {
      throw new CffCharStringError(`CFF glyph ${glyphId} has more than ${CFF_MAX_SEGMENTS_PER_GLYPH} segments.`);
    }
    this.fontSegments++;
    if (this.fontSegments > this.segmentBudget) {
      throw new CffCharStringError(`CFF font exceeds the budget of ${this.segmentBudget} path segments.`);
    }
  }

  private rlineto(state: StackState, glyphId: number): void {
    const a = state.stack;
    if (a.length === 0 || a.length % ARGS_PER_LINE !== 0) {
      throw new CffCharStringError(`CFF glyph ${glyphId} gives rlineto ${a.length} arguments.`);
    }
    for (let i = 0; i < a.length; i += ARGS_PER_LINE) this.addLine(state, glyphId, a[i], a[i + 1]);
    a.length = 0;
  }

  private hvlineto(state: StackState, glyphId: number, horizontalFirst: boolean): void {
    const a = state.stack;
    if (a.length === 0) throw new CffCharStringError(`CFF glyph ${glyphId} gives hlineto/vlineto no arguments.`);
    let horizontal = horizontalFirst;
    for (const delta of a) {
      if (horizontal) {
        this.addLine(state, glyphId, delta, 0);
      } else {
        this.addLine(state, glyphId, 0, delta);
      }
      horizontal = !horizontal;
    }
    a.length = 0;
  }

  private rrcurveto(state: StackState, glyphId: number): void {
    const a = state.stack;
    if (a.length === 0 || a.length % ARGS_PER_CURVE !== 0) {
      throw new CffCharStringError(`CFF glyph ${glyphId} gives rrcurveto ${a.length} arguments.`);
    }
    for (let i = 0; i < a.length; i += ARGS_PER_CURVE) {
      this.addCurve(state, glyphId, [a[i], a[i + 1], a[i + 2], a[i + 3], a[i + 4], a[i + 5]]);
    }
    a.length = 0;
  }

  private rcurveline(state: StackState, glyphId: number): void {
    const a = state.stack;
    if (a.length < MIN_ARGS_CURVE_LINE || (a.length - ARGS_PER_LINE) % ARGS_PER_CURVE !== 0) {
      throw new CffCharStringError(`CFF glyph ${glyphId} gives rcurveline ${a.length} arguments.`);
    }
    let i = 0;
    for (; i + ARGS_PER_CURVE <= a.length - ARGS_PER_LINE; i += ARGS_PER_CURVE) {
      this.addCurve(state, glyphId, [a[i], a[i + 1], a[i + 2], a[i + 3], a[i + 4], a[i + 5]]);
    }
    this.addLine(state, glyphId, a[i], a[i + 1]);
    a.length = 0;
  }

  private rlinecurve(state: StackState, glyphId: number): void {
    const a = state.stack;
    if (a.length < MIN_ARGS_CURVE_LINE || (a.length - ARGS_PER_CURVE) % ARGS_PER_LINE !== 0) {
      throw new CffCharStringError(`CFF glyph ${glyphId} gives rlinecurve ${a.length} arguments.`);
    }
    let i = 0;
    for (; i < a.length - ARGS_PER_CURVE; i += ARGS_PER_LINE) this.addLine(state, glyphId, a[i], a[i + 1]);
    this.addCurve(state, glyphId, [a[i], a[i + 1], a[i + 2], a[i + 3], a[i + 4], a[i + 5]]);
    a.length = 0;
  }

  private hhvvcurveto(state: StackState, glyphId: number, horizontal: boolean): void {
    const a = state.stack;
    const extra = a.length % ARGS_PER_COMPACT_CURVE;
    if (a.length < ARGS_PER_COMPACT_CURVE || extra > 1) {
      throw new CffCharStringError(`CFF glyph ${glyphId} gives hhcurveto/vvcurveto ${a.length} arguments.`);
    }
    let i = 0;
    let lead = extra === 1 ? a[i++] : 0;
    for (; i < a.length; i += ARGS_PER_COMPACT_CURVE) {
      if (horizontal) {
        // hhcurveto: dxa dxb dyb dxc, with the optional leading dy1 applying to the first curve only.
        this.addCurve(state, glyphId, [a[i], lead, a[i + 1], a[i + 2], a[i + 3], 0]);
      } else {
        // vvcurveto: dya dxb dyb dyc, with the optional leading dx1 applying to the first curve only.
        this.addCurve(state, glyphId, [lead, a[i], a[i + 1], a[i + 2], 0, a[i + 3]]);
      }
      lead = 0;
    }
    a.length = 0;
  }

  private hvvhcurveto(state: StackState, glyphId: number, horizontalFirst: boolean): void {
    const a = state.stack;
    const extra = a.length % ARGS_PER_COMPACT_CURVE;
    if (a.length < ARGS_PER_COMPACT_CURVE || extra > 1) {
      throw new CffCharStringError(`CFF glyph ${glyphId} gives hvcurveto/vhcurveto ${a.length} arguments.`);
    }
    let horizontal = horizontalFirst;
    for (let i = 0; i + ARGS_PER_COMPACT_CURVE <= a.length; i += ARGS_PER_COMPACT_CURVE) {
      const last = i + ARGS_PER_COMPACT_CURVE + extra === a.length;
      const tail = last && extra === 1 ? a[i + ARGS_PER_COMPACT_CURVE] : 0;
      if (horizontal) {
        // dx1 dx2 dy2 dy3 (dxf): starts horizontal, ends vertical unless a final dxf is given.
        this.addCurve(state, glyphId, [a[i], 0, a[i + 1], a[i + 2], tail, a[i + 3]]);
      } else {
        // dy1 dx2 dy2 dx3 (dyf): starts vertical, ends horizontal unless a final dyf is given.
        this.addCurve(state, glyphId, [0, a[i], a[i + 1], a[i + 2], a[i + 3], tail]);
      }
      horizontal = !horizontal;
    }
    a.length = 0;
  }

  private endChar(state: StackState, glyphId: number, allowSeac: boolean, privateData: PrivateData): RunResult {
    this.takeWidth(state, glyphId, [0, SEAC_ARGUMENTS], 'endchar');
    this.closeContour(state);
    const width = state.widthDelta === null ? privateData.defaultWidthX : privateData.nominalWidthX + state.widthDelta;
    if (state.stack.length === 0) {
      return { width, contours: state.contours };
    }
    if (!allowSeac) {
      throw new CffCharStringError(`CFF glyph ${glyphId} nests a seac accent inside a seac component.`);
    }
    const [adx, ady, bchar, achar] = state.stack;
    for (const code of [bchar, achar]) {
      if (!Number.isInteger(code) || code < 0 || code >= SEAC_CHAR_CODE_LIMIT) {
        throw new CffCharStringError(`CFF glyph ${glyphId} has an invalid seac character code.`);
      }
    }
    const base = this.run(this.glyphForStandardCode(bchar), false);
    const accent = this.run(this.glyphForStandardCode(achar), false);
    const shifted = accent.contours.map((contour) => translateContour(contour, adx, ady));
    return { width, contours: [...base.contours, ...shifted] };
  }

  private binary(state: StackState, glyphId: number, op: (a: number, b: number) => number): void {
    const b = this.popNumber(state, glyphId);
    const a = this.popNumber(state, glyphId);
    this.push(state, op(a, b));
  }

  private unary(state: StackState, glyphId: number, op: (a: number) => number): void {
    this.push(state, op(this.popNumber(state, glyphId)));
  }

  private escapeOperator(state: StackState, glyphId: number, op: number): void {
    const stack = state.stack;
    switch (op) {
      case CS_ESC_DOTSECTION:
        stack.length = 0;
        return;
      case CS_ESC_FLEX:
        this.flex(state, glyphId);
        return;
      case CS_ESC_HFLEX:
        this.hflex(state, glyphId);
        return;
      case CS_ESC_HFLEX1:
        this.hflex1(state, glyphId);
        return;
      case CS_ESC_FLEX1:
        this.flex1(state, glyphId);
        return;
      case CS_ESC_AND:
        this.binary(state, glyphId, (a, b) => (a !== 0 && b !== 0 ? 1 : 0));
        return;
      case CS_ESC_OR:
        this.binary(state, glyphId, (a, b) => (a !== 0 || b !== 0 ? 1 : 0));
        return;
      case CS_ESC_NOT:
        this.unary(state, glyphId, (a) => (a === 0 ? 1 : 0));
        return;
      case CS_ESC_ABS:
        this.unary(state, glyphId, Math.abs);
        return;
      case CS_ESC_ADD:
        this.binary(state, glyphId, (a, b) => a + b);
        return;
      case CS_ESC_SUB:
        this.binary(state, glyphId, (a, b) => a - b);
        return;
      case CS_ESC_DIV:
        this.binary(state, glyphId, (a, b) => {
          if (b === 0) throw new CffCharStringError(`CFF glyph ${glyphId} divides by zero.`);
          return a / b;
        });
        return;
      case CS_ESC_NEG:
        this.unary(state, glyphId, (a) => -a);
        return;
      case CS_ESC_EQ:
        this.binary(state, glyphId, (a, b) => (a === b ? 1 : 0));
        return;
      case CS_ESC_DROP:
        this.popNumber(state, glyphId);
        return;
      case CS_ESC_MUL:
        this.binary(state, glyphId, (a, b) => a * b);
        return;
      case CS_ESC_SQRT:
        this.unary(state, glyphId, (a) => {
          if (a < 0) throw new CffCharStringError(`CFF glyph ${glyphId} takes the square root of a negative number.`);
          return Math.sqrt(a);
        });
        return;
      case CS_ESC_DUP: {
        const top = this.popNumber(state, glyphId);
        this.push(state, top);
        this.push(state, top);
        return;
      }
      case CS_ESC_EXCH: {
        const b = this.popNumber(state, glyphId);
        const a = this.popNumber(state, glyphId);
        this.push(state, b);
        this.push(state, a);
        return;
      }
      case CS_ESC_PUT: {
        const slot = this.popNumber(state, glyphId);
        const value = this.popNumber(state, glyphId);
        state.transient[this.transientSlot(slot, glyphId)] = value;
        return;
      }
      case CS_ESC_GET: {
        const slot = this.popNumber(state, glyphId);
        this.push(state, state.transient[this.transientSlot(slot, glyphId)]);
        return;
      }
      case CS_ESC_IFELSE: {
        const v2 = this.popNumber(state, glyphId);
        const v1 = this.popNumber(state, glyphId);
        const s2 = this.popNumber(state, glyphId);
        const s1 = this.popNumber(state, glyphId);
        this.push(state, v1 <= v2 ? s1 : s2);
        return;
      }
      case CS_ESC_INDEX: {
        const selector = this.popNumber(state, glyphId);
        if (!Number.isInteger(selector)) {
          throw new CffCharStringError(`CFF glyph ${glyphId} uses a fractional index operand.`);
        }
        const from = Math.max(selector, 0);
        if (from >= stack.length) {
          throw new CffCharStringError(`CFF glyph ${glyphId} indexes past the bottom of the stack.`);
        }
        this.push(state, stack[stack.length - 1 - from]);
        return;
      }
      case CS_ESC_ROLL:
        this.roll(state, glyphId);
        return;
      case CS_ESC_RANDOM:
        throw new CffCharStringError(`CFF glyph ${glyphId} uses random, which would make the output nondeterministic.`);
      default:
        throw new CffCharStringError(`CFF glyph ${glyphId} uses the reserved operator 12 ${op}.`);
    }
  }

  private transientSlot(slot: number, glyphId: number): number {
    if (!Number.isInteger(slot) || slot < 0 || slot >= TRANSIENT_ARRAY_SIZE) {
      throw new CffCharStringError(`CFF glyph ${glyphId} uses transient array slot ${slot}.`);
    }
    return slot;
  }

  private roll(state: StackState, glyphId: number): void {
    const shift = this.popNumber(state, glyphId);
    const count = this.popNumber(state, glyphId);
    const stack = state.stack;
    if (!Number.isInteger(count) || !Number.isInteger(shift) || count < 0 || count > stack.length) {
      throw new CffCharStringError(`CFF glyph ${glyphId} rolls ${count} of ${stack.length} stack elements.`);
    }
    if (count === 0) return;
    const window = stack.splice(stack.length - count, count);
    const amount = ((shift % count) + count) % count;
    // A positive shift moves elements toward the top of the stack, wrapping the top to the bottom.
    for (let i = 0; i < count; i++) {
      stack.push(window[(i - amount + count) % count]);
    }
  }

  private flex(state: StackState, glyphId: number): void {
    const a = state.stack;
    if (a.length !== FLEX_ARGS) throw new CffCharStringError(`CFF glyph ${glyphId} gives flex ${a.length} arguments.`);
    this.addCurve(state, glyphId, [a[0], a[1], a[2], a[3], a[4], a[5]]);
    this.addCurve(state, glyphId, [a[6], a[7], a[8], a[9], a[10], a[11]]);
    a.length = 0;
  }

  private hflex(state: StackState, glyphId: number): void {
    const a = state.stack;
    if (a.length !== HFLEX_ARGS) throw new CffCharStringError(`CFF glyph ${glyphId} gives hflex ${a.length} arguments.`);
    this.addCurve(state, glyphId, [a[0], 0, a[1], a[2], a[3], 0]);
    this.addCurve(state, glyphId, [a[4], 0, a[5], -a[2], a[6], 0]);
    a.length = 0;
  }

  private hflex1(state: StackState, glyphId: number): void {
    const a = state.stack;
    if (a.length !== HFLEX1_ARGS) throw new CffCharStringError(`CFF glyph ${glyphId} gives hflex1 ${a.length} arguments.`);
    this.addCurve(state, glyphId, [a[0], a[1], a[2], a[3], a[4], 0]);
    this.addCurve(state, glyphId, [a[5], 0, a[6], a[7], a[8], -(a[1] + a[3] + a[7])]);
    a.length = 0;
  }

  private flex1(state: StackState, glyphId: number): void {
    const a = state.stack;
    if (a.length !== FLEX1_ARGS) throw new CffCharStringError(`CFF glyph ${glyphId} gives flex1 ${a.length} arguments.`);
    const dx = a[0] + a[2] + a[4] + a[6] + a[8];
    const dy = a[1] + a[3] + a[5] + a[7] + a[9];
    this.addCurve(state, glyphId, [a[0], a[1], a[2], a[3], a[4], a[5]]);
    if (Math.abs(dx) > Math.abs(dy)) {
      this.addCurve(state, glyphId, [a[6], a[7], a[8], a[9], a[10], -dy]);
    } else {
      this.addCurve(state, glyphId, [a[6], a[7], a[8], a[9], -dx, a[10]]);
    }
    a.length = 0;
  }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/** Parses a CFF 1 table. Throws CffFormatError for any structural problem. */
export function parseCff(data: Buffer): CffFont {
  try {
    return parseCffUnchecked(data);
  } catch (error) {
    if (error instanceof RangeError) {
      throw new CffFormatError('CFF table reads outside its own bounds.');
    }
    throw error;
  }
}

function validateCffHeader(data: Buffer): number {
  if (data.length < HEADER_MIN_BYTES) {
    throw new CffFormatError('CFF table is shorter than its 4-byte header.');
  }
  if (data.length > CFF_MAX_TABLE_BYTES) {
    throw new CffFormatError(`CFF table is larger than ${CFF_MAX_TABLE_BYTES} bytes.`);
  }
  if (data[0] !== SUPPORTED_MAJOR_VERSION) {
    throw new CffFormatError(`CFF major version ${data[0]} is not supported; only version 1 is.`);
  }
  const hdrSize = data[2];
  const headerOffSize = data[3];
  if (hdrSize < HEADER_MIN_BYTES || hdrSize > data.length) {
    throw new CffFormatError(`CFF header size ${hdrSize} is invalid.`);
  }
  if (headerOffSize < INDEX_MIN_OFFSET_SIZE || headerOffSize > INDEX_MAX_OFFSET_SIZE) {
    throw new CffFormatError(`CFF header offSize ${headerOffSize} must be 1 to 4.`);
  }
  return hdrSize;
}

/** Returns the Private DICT data a font DICT (or the Top DICT) refers to; absent references mean empty defaults. */
function readPrivateFor(
  data: Buffer,
  dict: DictMap,
  what: string,
  cache: Map<string, PrivateData>,
  budget: { remaining: number }
): PrivateData {
  const reference = privateReference(dict, what);
  if (reference === null) return EMPTY_PRIVATE;
  const key = `${reference.offset}:${reference.size}`;
  let privateData = cache.get(key);
  if (privateData === undefined) {
    // Distinct Private DICTs of a real font do not overlap, so together they cannot exceed the table.
    // Overlapping ranges would let a few font DICTs make the parser re-read the same bytes many times.
    chargePrivateBudget(budget, reference.size, what);
    privateData = readPrivate(data, reference.size, reference.offset, what);
    if (privateData.subrs !== null) {
      chargePrivateBudget(budget, privateData.subrs.end - privateData.subrs.offsetArrayStart, what);
    }
    cache.set(key, privateData);
  }
  return privateData;
}

function chargePrivateBudget(budget: { remaining: number }, bytes: number, what: string): void {
  budget.remaining -= bytes;
  if (budget.remaining < 0) {
    throw new CffFormatError(`CFF ${what} Private DICT data overlaps other Private DICTs or exceeds the table size.`);
  }
}

function readCidFontDicts(
  data: Buffer,
  topDict: DictMap,
  topMatrix: CffMatrix | null,
  numGlyphs: number
): { fontDicts: FontDictInfo[]; fdSelect: Uint8Array } {
  if (topDict.get(OP_ROS)?.length !== ROS_OPERANDS) {
    throw new CffFormatError('CFF ROS operator needs three operands.');
  }
  const fdArrayOffset = dictInteger(topDict, OP_FD_ARRAY, 'Top DICT');
  const fdSelectOffset = dictInteger(topDict, OP_FD_SELECT, 'Top DICT');
  if (fdArrayOffset === undefined || fdSelectOffset === undefined) {
    throw new CffFormatError('A CID-keyed CFF font needs both FDArray and FDSelect.');
  }
  const fdArray = readIndex(data, fdArrayOffset, 'FDArray');
  if (fdArray.count === 0 || fdArray.count > MAX_FONT_DICTS) {
    throw new CffFormatError(`CFF FDArray holds ${fdArray.count} font DICTs.`);
  }
  const privateCache = new Map<string, PrivateData>();
  const privateBudget = { remaining: data.length };
  const fontDicts: FontDictInfo[] = [];
  for (let i = 0; i < fdArray.count; i++) {
    const what = `font DICT ${i}`;
    const fdDict = parseDict(data, indexEntry(data, fdArray, i), what);
    const fdMatrix = dictMatrix(fdDict, what);
    let matrix: CffMatrix | null = fdMatrix ?? topMatrix;
    if (fdMatrix !== null && topMatrix !== null) matrix = composeMatrices(topMatrix, fdMatrix);
    fontDicts.push({ privateData: readPrivateFor(data, fdDict, what, privateCache, privateBudget), matrix });
  }
  return { fontDicts, fdSelect: readFdSelect(data, fdSelectOffset, numGlyphs, fontDicts.length) };
}

function parseCffUnchecked(data: Buffer): CffFont {
  const hdrSize = validateCffHeader(data);

  const nameIndex = readIndex(data, hdrSize, 'Name');
  const topDictIndex = readIndex(data, nameIndex.end, 'Top DICT');
  if (topDictIndex.count !== 1 || nameIndex.count !== 1) {
    throw new CffFormatError('An OpenType CFF table holds exactly one font (one Name and one Top DICT entry).');
  }
  const stringIndex = readIndex(data, topDictIndex.end, 'String');
  const globalSubrs = readIndex(data, stringIndex.end, 'Global Subr');

  const topDict = parseDict(data, indexEntry(data, topDictIndex, 0), 'Top DICT');
  const charstringType = dictInteger(topDict, OP_CHARSTRING_TYPE, 'Top DICT');
  if (charstringType !== undefined && charstringType !== CHARSTRING_TYPE_2) {
    throw new CffFormatError(`CFF CharstringType ${charstringType} is not supported; only Type 2 is.`);
  }

  const charStringsOffset = dictInteger(topDict, OP_CHARSTRINGS, 'Top DICT');
  if (charStringsOffset === undefined || charStringsOffset >= data.length) {
    throw new CffFormatError('CFF Top DICT has no valid CharStrings offset.');
  }
  const charStrings = readIndex(data, charStringsOffset, 'CharStrings');
  if (charStrings.count === 0 || charStrings.count > MAX_GLYPHS) {
    throw new CffFormatError(`CFF CharStrings INDEX holds ${charStrings.count} glyphs.`);
  }

  const charset = readCharset(data, dictInteger(topDict, OP_CHARSET, 'Top DICT') ?? CHARSET_ISO_ADOBE, charStrings.count);
  const isCidKeyed = topDict.has(OP_ROS);
  const topMatrix = dictMatrix(topDict, 'Top DICT');

  if (isCidKeyed) {
    const { fontDicts, fdSelect } = readCidFontDicts(data, topDict, topMatrix, charStrings.count);
    return new CffFont({ data, charStrings, globalSubrs, fontDicts, fdSelect, charset, isCidKeyed: true });
  }
  const privateData = readPrivateFor(data, topDict, 'Top DICT', new Map(), { remaining: data.length });
  const fontDicts: FontDictInfo[] = [{ privateData, matrix: topMatrix }];
  return new CffFont({ data, charStrings, globalSubrs, fontDicts, fdSelect: null, charset, isCidKeyed: false });
}
