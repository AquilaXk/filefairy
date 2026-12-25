import { ZipArchive } from '../../archive/zip-archive';
import sharp from 'sharp';
import { PayloadLimitError } from '../../types';
import { resolveLanguage } from '../document-language';
import { redrawAsPng } from '../image-to-png';
import { uniqueAnchors } from './anchors';
import {
  continuousBreakAfterTextSection,
  finalDocumentSection,
  needsInitialContinuousBreakFix,
  samePageSize,
  withPageBreakBefore,
} from './docx-sections';
import { effectExtentPadEmu, NS_WPG, NS_WPS, pointsToEmu, shadowEffectXml, wordShapeAnchor } from './shape-xml';
import { setPicturesAmongShapes } from './word-page-pictures';
import { FURNITURE_SHAPE_BATCH_THRESHOLD, PAGE_SHAPE_BATCH_THRESHOLD, wordPageDrawingsXml, wordParagraphShapesXml } from './word-shape-batch';
import { escapeXmlText } from './xml-text';
import {
  attr,
  BLANK_FOOTER_RELATIONSHIP_ID,
  BLANK_HEADER_RELATIONSHIP_ID,
  blankFurnitureParts,
  buildDocumentRelationships,
  contentTypesXml,
  corePropertiesXml,
  FILLER_LINE_TWIPS,
  FILLER_SPACING,
  FOOTER_RELATIONSHIP_ID,
  FOOTNOTE_CONTINUATION_ID,
  FOOTNOTE_SEPARATOR_ID,
  HEADER_RELATIONSHIP_ID,
  HEADING_LEVELS,
  LIST_LEVELS,
  NS_R,
  NS_W,
  numberingXml,
  omitsFurniture,
  REL_BASE,
  relationshipsXml,
  settingsPartXml,
  stylesXml,
  uniformSolidBackground,
  XML_HEADER,
  type Relationship,
} from './docx-parts';
import type {
  Block,
  DocumentImage,
  DocumentModel,
  ImageBlock,
  ImageCrop,
  ImageFormat,
  Inline,
  ListBlock,
  NoteDefinition,
  PageDropShadow,
  PageShape,
  ParagraphBlock,
  ParagraphFormat,
  Section,
  TableBlock,
  TableCellBlock,
} from './model';
import { IMAGE_MIME, bodyBlocks, cellBlocks, imagesById, notesOf, walkBlocks, walkRuns } from './support';

/**
 * DOCX (ECMA-376 Part 1, WordprocessingML) from a structured document: headings use the Heading1 to Heading6 styles
 * (`w:pStyle`), lists use `numbering.xml` abstract and concrete numbering (section 17.9), tables are `w:tbl` with
 * `gridSpan`, `vMerge` and shading, columns are `w:cols` of the section properties (section 17.6.4), running headers
 * and footers are `w:hdr` and `w:ftr` parts, hyperlinks go through relationships and bookmarks, footnotes and endnotes
 * are parts referenced from the text, and pictures are `w:drawing` inline pictures whose original bytes are the files
 * in `word/media`. A picture type Word cannot hold is redrawn as PNG.
 */

/** Most pictures one document may carry. */
export const DOCX_WRITER_MAX_IMAGES = 5_000;
/** Internal option symbol capping total WordML anchored vector shapes when bridging to legacy formats. */
export const DOCX_MAX_ANCHORED_SHAPES = Symbol('DOCX_MAX_ANCHORED_SHAPES');
const MAX_LAYOUT_TABLE_WRAPPER_ROWS = 4;
const MAX_LAYOUT_CELL_PARAGRAPHS = 200;
const MAX_DOCX_TABLE_ROWS = 400;

const TWIPS_PER_POINT = 20;
const EMU_PER_POINT = 12_700;
const EMU_PER_PIXEL = 9_525;
const HALF_POINTS = 2;
const DEFAULT_COLUMN_GAP_TWIPS = 720;
const MIN_TABLE_COLUMN_TWIPS = 240;
/** Minimum grid column width in page-flow mode (1 pt) so narrow lattice slivers do not inflate and shrink text columns. */
const MIN_PAGE_FLOW_COLUMN_TWIPS = 20;
const BOOKMARK_NAME_LIMIT = 40;
const MONOSPACE_FONT = 'Courier New';
/** Picture types Word holds natively; any other is redrawn as PNG. */
const WORD_IMAGE_FORMATS: ReadonlySet<ImageFormat> = new Set(['jpeg', 'png', 'gif', 'bmp', 'tiff']);
/** Picture formats that are already compressed and should be stored without re-deflating in the DOCX ZIP. */
const PRECOMPRESSED_MEDIA_FORMATS: ReadonlySet<ImageFormat> = new Set(['jpeg', 'png', 'gif']);
const MEDIA_EXTENSION: Readonly<Record<ImageFormat, string>> = { jpeg: 'jpeg', png: 'png', gif: 'gif', bmp: 'bmp', tiff: 'tiff', svg: 'png' };
const NS_WP = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing';
const NS_A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const NS_PIC = 'http://schemas.openxmlformats.org/drawingml/2006/picture';
const RTL_LETTER = /[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}]/u;
const LINE_OR_TAB = /[\n\t]/;
const LINE_OR_TAB_ALL = /[\n\t]/g;

export interface DocxWriteOptions {
  /** Document title for the core properties; a title the document states takes precedence. */
  title?: string;
  /** Requested content language; validated as a BCP 47 tag. */
  language?: string;
  /** Omit anchored DrawingML shapes when the document exceeds this count (e.g., dense vector CAD/GIS PDFs bridged to `.doc`). */
  maxAnchoredShapes?: number;
}

/** DrawingML measures a share in thousandths of a percent. */
const percentOf = (share: number): number => Math.round(share * 100_000);

/** Twips of `points`; a length that is not a finite number is a bug upstream and never reaches the XML. */
const twips = (points: number): number => {
  const value = Math.round(points * TWIPS_PER_POINT);
  if (!Number.isFinite(value)) throw new Error(`DOCX length is not a finite number: ${points}`);
  return value;
};
/** Distance of a running header from the top edge and of a running footer from the bottom edge, when the document does not say (one half inch). */
const DEFAULT_FURNITURE_DISTANCE_PT = 36;
const DEFAULT_CELL_PADDING_TWIPS = 80;

// ---------------------------------------------------------------------------------------------
// Package state
// ---------------------------------------------------------------------------------------------

interface MediaFile {
  /** Path inside `word/`. */
  path: string;
  format: ImageFormat;
  data: Uint8Array;
  widthEmu: number;
  heightEmu: number;
}

/** Everything shared by the parts of one package: pictures, bookmarks, note numbers and the running ids. */
class PackageState {
  readonly media = new Map<number, MediaFile>();
  readonly bookmarks = new Map<string, { name: string; id: number }>();
  /** Package-wide number of each cited note, by `kind:id`. */
  readonly noteNumbers = new Map<string, number>();
  readonly anchors = new Set<string>();
  /** Metafiles of dense shape runs (`word-shape-batch.ts`), by the path inside `word/`. */
  readonly metafiles = new Map<string, Uint8Array>();
  private nextBookmark = 0;
  private nextDrawing = 0;

  drawingId(): number {
    this.nextDrawing += 1;
    return this.nextDrawing;
  }

  /** The content type of each media extension in the package. */
  mediaTypes(): Map<string, string> {
    const types = new Map<string, string>();
    for (const media of this.media.values()) types.set(media.path.slice(media.path.lastIndexOf('.') + 1), IMAGE_MIME[media.format]);
    if (this.metafiles.size > 0) types.set('emf', 'image/x-emf');
    return types;
  }

  writeMedia(add: (name: string, data: Uint8Array, compression?: 'STORE' | 'DEFLATE') => void): void {
    for (const media of this.media.values()) {
      add(`word/${media.path}`, media.data, PRECOMPRESSED_MEDIA_FORMATS.has(media.format) ? 'STORE' : undefined);
    }
    for (const [path, data] of this.metafiles) add(`word/${path}`, data);
  }

  addMetafile(data: Uint8Array): string {
    const path = `media/shapes${this.metafiles.size + 1}.emf`;
    this.metafiles.set(path, data);
    return path;
  }

  bookmark(name: string): { name: string; id: number } {
    let entry = this.bookmarks.get(name);
    if (!entry) {
      this.nextBookmark += 1;
      const safe = `_${name.replace(/[^A-Za-z0-9_]/g, '_')}`.slice(0, BOOKMARK_NAME_LIMIT - 4);
      entry = { name: `${safe}${this.nextBookmark}`.slice(0, BOOKMARK_NAME_LIMIT), id: this.nextBookmark };
      this.bookmarks.set(name, entry);
    }
    return entry;
  }
}

async function prepareMedia(image: DocumentImage, index: number): Promise<MediaFile> {
  let { format, data } = image;
  if (!WORD_IMAGE_FORMATS.has(format)) {
    data = await redrawAsPng(Buffer.from(data), IMAGE_MIME[format]);
    format = 'png';
  }
  let width = image.pixelWidth;
  let height = image.pixelHeight;
  if (format !== image.format || width === undefined || height === undefined) {
    const metadata = await sharp(Buffer.from(data)).metadata();
    width = metadata.width ?? 1;
    height = metadata.height ?? 1;
  }
  return { path: `media/image${index + 1}.${MEDIA_EXTENSION[format]}`, format, data, widthEmu: width * EMU_PER_PIXEL, heightEmu: height * EMU_PER_PIXEL };
}

// ---------------------------------------------------------------------------------------------
// Runs and paragraphs
// ---------------------------------------------------------------------------------------------

/** Text with tabs and line breaks as the elements Word expects. */
function textElements(text: string): string {
  const parts = text.split(LINE_OR_TAB);
  const breaks = text.match(LINE_OR_TAB_ALL) ?? [];
  let xml = '';
  parts.forEach((part, index) => {
    if (part !== '') xml += `<w:t xml:space="preserve">${escapeXmlText(part)}</w:t>`;
    const separator = breaks[index];
    if (separator === '\t') xml += '<w:tab/>';
    else if (separator === '\n') xml += '<w:br/>';
  });
  return xml;
}

interface ParagraphProperties {
  style?: string;
  numbering?: { level: number; id: number };
  border?: string;
  /** Background as six hex digits. */
  shading?: string;
  /** Height in points the paragraph holds open (an exact line height) for the shapes that hang on it. */
  spacerPt?: number;
  rtl?: boolean;
  align?: ParagraphBlock['align'];
  /** The spacing, indents and alignment the PDF page set the paragraph with. */
  format?: ParagraphFormat;
  /** The spacer paragraph is held to its height even when that is none (a document that keeps the spacing of its pages). */
  fixedSpacer?: boolean;
  pageBreakBefore?: boolean;
  sectPr?: string;
}

const JUSTIFICATION: Record<ParagraphBlock['align'], string> = { left: 'left', center: 'center', right: 'right', justify: 'both' };

/** Width slack (points) around a positioned table inside its `wp:anchor` textbox so outer borders do not clip. */
const POSITIONED_TABLE_WIDTH_SLACK_PT = 2;
/** Height slack (points) for the trailing 1 pt paragraph inside a positioned table textbox (`a:spAutoFit` grows if needed). */
const POSITIONED_TABLE_HEIGHT_SLACK_PT = 4;
const DEFAULT_TABLE_ROW_HEIGHT_PT = 14;

/** Width in points of a space at the size of a gap run (one point, in a face whose space is a quarter of an em wide). */
const GAP_RUN_SPACE_PT = 0.25;

/**
 * A stretch of empty space between two pieces of a line, as a one-point space that the character spacing widens to the gap. A tab would
 * hold it as well, but the office suite sets none in a frame whose text reads up the page (`w:textDirection` `btLr`).
 */
function gapRunXml(gapPt: number): string {
  const spacing = Math.max(0, Math.round((gapPt - GAP_RUN_SPACE_PT) * TWIPS_PER_POINT));
  return `<w:r><w:rPr><w:spacing w:val="${spacing}"/><w:sz w:val="2"/><w:szCs w:val="2"/></w:rPr><w:t xml:space="preserve"> </w:t></w:r>`;
}

/** `w:framePr` for a paragraph set at a place on the page; `w:wrap="none"` disables text wrapping so frames never displace body text or tables. */
function framePropertiesXml(frame: NonNullable<ParagraphFormat['frame']>): string {
  // A frame that holds a line turned a quarter has the length of the line for its height, which the text must not run past.
  const height = frame.heightPt === undefined ? '' : ` w:h="${twips(frame.heightPt)}" w:hRule="exact"`;
  return `<w:framePr w:w="${twips(frame.widthPt)}"${height} w:hSpace="0" w:vSpace="0" w:wrap="none" w:vAnchor="page" w:hAnchor="page" w:x="${twips(frame.xPt)}" w:y="${twips(frame.yPt)}"/>`;
}

/** The spacing and indents of a paragraph set as its PDF page set it: an exact line height and the page's gap above, no gap below. */
function formatXml(format: ParagraphFormat): string {
  const spacing = `<w:spacing w:before="${twips(format.beforePt)}" w:after="0" w:line="${twips(format.lineHeightPt)}" w:lineRule="exact"/>`;
  const first = Math.round(twips(format.firstLinePt));
  let firstLine = '';
  if (first < 0) firstLine = ` w:hanging="${-first}"`;
  else if (first > 0) firstLine = ` w:firstLine="${first}"`;
  return `${spacing}<w:ind w:left="${twips(format.leftPt)}" w:right="${twips(format.rightPt)}"${firstLine}/>`;
}

/** `w:pPr` with its children in the order the schema fixes. */
function paragraphProperties(props: ParagraphProperties): string {
  let xml = '';
  if (props.style) xml += `<w:pStyle w:val="${attr(props.style)}"/>`;
  if (props.format && props.style?.startsWith('Heading')) xml += '<w:keepNext w:val="0"/>';
  if (props.pageBreakBefore) xml += '<w:pageBreakBefore/>';
  if (props.format?.frame) xml += framePropertiesXml(props.format.frame);
  if (props.numbering) xml += `<w:numPr><w:ilvl w:val="${props.numbering.level}"/><w:numId w:val="${props.numbering.id}"/></w:numPr>`;
  if (props.border) xml += props.border;
  if (props.shading) xml += `<w:shd w:val="clear" w:color="auto" w:fill="${props.shading}"/>`;
  if (props.rtl) xml += '<w:bidi/>';
  if (props.spacerPt !== undefined && (props.spacerPt > 0 || props.fixedSpacer)) xml += `<w:spacing w:before="0" w:after="0" w:line="${props.fixedSpacer ? Math.max(FILLER_LINE_TWIPS, twips(props.spacerPt)) : twips(props.spacerPt)}" w:lineRule="exact"/>`;
  else if (props.format) xml += formatXml(props.format);
  const align = props.format?.align ?? props.align;
  if (align && align !== 'left') xml += `<w:jc w:val="${JUSTIFICATION[align]}"/>`;
  if (props.format?.frame?.direction) xml += `<w:textDirection w:val="${props.format.frame.direction}"/>`;
  if (props.sectPr) xml += props.sectPr;
  return xml === '' ? '' : `<w:pPr>${xml}</w:pPr>`;
}

interface Piece {
  /** XML of the piece; a paragraph takes the section properties that end its section. */
  render(sectPr?: string): string;
  /** The piece is a paragraph and can carry section properties of its own. */
  carriesSection: boolean;
}

/** What hangs on a paragraph: the page's shapes and pictures, and the drawings written just before the text and just before the shapes. */
interface ParagraphDrawings {
  shapes?: readonly PageShape[];
  pictures?: readonly ImageBlock[];
  extra?: string;
  leading?: string;
}

/** The relationships and numbering references of one part (document, footnotes or endnotes). */
class PartWriter {
  readonly relationships: Relationship[] = [];
  private nextRelationship = 0;

  constructor(
    private readonly model: DocumentModel,
    private readonly state: PackageState,
    private availableTwips: number,
    private readonly emitAnchoredShapes = true,
    private readonly batchPageShapes = false
  ) {}

  setAvailableTwips(availableTwips: number): void {
    this.availableTwips = availableTwips;
  }

  private relate(type: string, target: string, external: boolean): string {
    const existing = this.relationships.find((rel) => rel.type === type && rel.target === target && rel.external === external);
    if (existing) return existing.id;
    this.nextRelationship += 1;
    const id = `rId${this.nextRelationship}`;
    this.relationships.push({ id, type, target, external });
    return id;
  }

  private runXml(run: Inline, size: number | undefined, linked: boolean, skipMonospaceFont = false): string {
    if (run.text === '') return '';
    if (run.gapPt !== undefined) return gapRunXml(run.gapPt);
    const props: string[] = [];
    if (linked) props.push('<w:rStyle w:val="Hyperlink"/>');
    if (run.monospace && !skipMonospaceFont) props.push(`<w:rFonts w:ascii="${MONOSPACE_FONT}" w:hAnsi="${MONOSPACE_FONT}" w:cs="${MONOSPACE_FONT}"/>`);
    if (run.bold) props.push('<w:b/><w:bCs/>');
    if (run.italic) props.push('<w:i/><w:iCs/>');
    if (run.strike) props.push('<w:strike/>');
    if (run.color) props.push(`<w:color w:val="${run.color}"/>`);
    if (run.widthPercent !== undefined) props.push(`<w:w w:val="${Math.round(run.widthPercent)}"/>`);
    const points = run.sizePt ?? size;
    if (points !== undefined) {
      const halfPoints = Number.isFinite(points) ? Math.max(1, Math.round(points * HALF_POINTS)) : Math.max(1, Math.round(this.model.bodySize * HALF_POINTS) || 1);
      props.push(`<w:sz w:val="${halfPoints}"/><w:szCs w:val="${halfPoints}"/>`);
    }
    if (run.underline) props.push('<w:u w:val="single"/>');
    if (run.shading) props.push(`<w:shd w:val="clear" w:color="auto" w:fill="${run.shading}"/>`);
    if (run.superscript) props.push('<w:vertAlign w:val="superscript"/>');
    if (run.subscript) props.push('<w:vertAlign w:val="subscript"/>');
    if (RTL_LETTER.test(run.text)) props.push('<w:rtl/>');
    return `<w:r>${props.length > 0 ? `<w:rPr>${props.join('')}</w:rPr>` : ''}${textElements(run.text)}</w:r>`;
  }

  private resolveDrawingGeometry(
    image: NonNullable<Inline['image']>,
    media: MediaFile,
    position?: NonNullable<ImageBlock['position']>,
    placement?: { stackingHeight?: number; crop?: ImageCrop; flipH?: boolean; flipV?: boolean }
  ): {
    widthEmu: number;
    heightEmu: number;
    origin?: { x: number; y: number };
    sourceRect: string;
    mirror: string;
  } {
    const sized = image.widthPt && image.heightPt ? { widthPt: image.widthPt, heightPt: image.heightPt } : undefined;
    const crop = sized && position ? placement?.crop : undefined;
    const visible =
      sized && crop && position
        ? {
            x: position.x + crop.left * sized.widthPt,
            y: position.y + crop.top * sized.heightPt,
            widthPt: sized.widthPt * (1 - crop.left - crop.right),
            heightPt: sized.heightPt * (1 - crop.top - crop.bottom),
          }
        : undefined;
    const shown = visible ?? sized;
    const widthEmu = shown ? Math.max(1, Math.round(shown.widthPt * EMU_PER_POINT)) : media.widthEmu;
    const heightEmu = shown ? Math.max(1, Math.round(shown.heightPt * EMU_PER_POINT)) : media.heightEmu;
    const flipH = Boolean(placement?.flipH);
    const flipV = Boolean(placement?.flipV);
    const stored = crop
      ? {
          left: flipH ? crop.right : crop.left,
          right: flipH ? crop.left : crop.right,
          top: flipV ? crop.bottom : crop.top,
          bottom: flipV ? crop.top : crop.bottom,
        }
      : undefined;
    const sourceRect = stored
      ? `<a:srcRect l="${percentOf(stored.left)}" t="${percentOf(stored.top)}" r="${percentOf(stored.right)}" b="${percentOf(stored.bottom)}"/>`
      : '';
    const mirror = `${flipH && position ? ' flipH="1"' : ''}${flipV && position ? ' flipV="1"' : ''}`;
    return { widthEmu, heightEmu, origin: visible ?? position, sourceRect, mirror };
  }

  /**
   * A picture in a run, or with `position` a picture set at that place on the page (points from its top left corner) that takes no room from the text.
   * `stackingHeight` puts a picture of a page among the page's shapes (zero, below them all, when absent); `crop` shows the part of it the page did.
   */
  private drawing(
    image: NonNullable<Inline['image']>,
    drawingId: number,
    position?: NonNullable<ImageBlock['position']>,
    shadow?: PageDropShadow,
    placement?: { stackingHeight?: number; crop?: ImageCrop; flipH?: boolean; flipV?: boolean }
  ): string {
    const media = this.state.media.get(image.imageId);
    if (!media) return '';
    const relationshipId = this.relate(`${REL_BASE}/image`, media.path, false);
    const { widthEmu, heightEmu, origin, sourceRect, mirror } = this.resolveDrawingGeometry(image, media, position, placement);
    const alt = attr(image.alt);
    const name = `Picture ${drawingId}`;
    const pad = effectExtentPadEmu(shadow);
    const effect = shadow
      ? shadowEffectXml(
          {
            color: Number.parseInt(shadow.color, 16),
            alpha: shadow.alpha,
            distPt: shadow.distPt,
            dirDeg: shadow.dirDeg,
            blurPt: shadow.blurPt,
          },
          pointsToEmu
        )
      : '';
    const anchoring = position
      ? `<wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="${placement?.stackingHeight ?? 0}" behindDoc="1" locked="0" layoutInCell="1" allowOverlap="1"><wp:simplePos x="0" y="0"/>` +
        `<wp:positionH relativeFrom="page"><wp:posOffset>${Math.round(origin!.x * EMU_PER_POINT)}</wp:posOffset></wp:positionH>` +
        `<wp:positionV relativeFrom="page"><wp:posOffset>${Math.round(origin!.y * EMU_PER_POINT)}</wp:posOffset></wp:positionV>` +
        `<wp:extent cx="${widthEmu}" cy="${heightEmu}"/><wp:effectExtent l="${pad}" t="${pad}" r="${pad}" b="${pad}"/><wp:wrapNone/>`
      : `<wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${widthEmu}" cy="${heightEmu}"/>`;
    return (
      `<w:r><w:drawing>${anchoring}<wp:docPr id="${drawingId}" name="${name}" descr="${alt}"/>` +
      '<wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr>' +
      `<a:graphic><a:graphicData uri="${NS_PIC}">` +
      `<pic:pic><pic:nvPicPr><pic:cNvPr id="${drawingId}" name="${name}" descr="${alt}"/><pic:cNvPicPr/></pic:nvPicPr>` +
      `<pic:blipFill><a:blip r:embed="${relationshipId}"/>${sourceRect}<a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
      `<pic:spPr><a:xfrm${mirror}><a:off x="0" y="0"/><a:ext cx="${widthEmu}" cy="${heightEmu}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom>${effect}</pic:spPr>` +
      `</pic:pic></a:graphicData></a:graphic></wp:${position ? 'anchor' : 'inline'}></w:drawing></w:r>`
    );
  }

  runsXml(runs: readonly Inline[], size?: number, skipMonospaceFont = false): string {
    let xml = '';
    let index = 0;
    while (index < runs.length) {
      const run = runs[index];
      if (run.image) {
        xml += this.drawing(run.image, this.state.drawingId());
      } else if (run.note) {
        const number = this.state.noteNumbers.get(`${run.note.kind}:${run.note.id}`);
        if (number !== undefined) {
          const element = run.note.kind === 'footnote' ? 'footnoteReference' : 'endnoteReference';
          xml += `<w:r><w:rPr><w:rStyle w:val="FootnoteReference"/></w:rPr><w:${element} w:id="${number}"/></w:r>`;
        }
      } else if (run.anchor !== undefined) {
        const mark = this.state.bookmark(run.anchor);
        xml += `<w:bookmarkStart w:id="${mark.id}" w:name="${attr(mark.name)}"/><w:bookmarkEnd w:id="${mark.id}"/>`;
      } else if (run.columnBreak) {
        xml += '<w:r><w:br w:type="column"/></w:r>';
      } else if (run.href !== undefined) {
        // Consecutive runs of one link share one w:hyperlink.
        const { href } = run;
        let linkRuns = '';
        while (index < runs.length && runs[index].href === href && runs[index].image === undefined && runs[index].note === undefined && runs[index].anchor === undefined && !runs[index].columnBreak) {
          linkRuns += this.runXml(runs[index], size, true, skipMonospaceFont);
          index += 1;
        }
        if (href.startsWith('#')) {
          // A link to a bookmark the document does not hold is plain text.
          xml += this.state.anchors.has(href.slice(1))
            ? `<w:hyperlink w:anchor="${attr(this.state.bookmark(href.slice(1)).name)}" w:history="1">${linkRuns}</w:hyperlink>`
            : linkRuns;
        } else {
          const id = this.relate(`${REL_BASE}/hyperlink`, href, true);
          xml += `<w:hyperlink r:id="${id}" w:history="1">${linkRuns}</w:hyperlink>`;
        }
        continue;
      } else {
        xml += this.runXml(run, size, false, skipMonospaceFont);
      }
      index += 1;
    }
    return xml;
  }

  /** An empty paragraph that holds a section break or separates tables: no taller than a point in a document that keeps the spacing of its pages. */
  fillerParagraph(sectPr?: string, pageBreakBefore = false): string {
    const pbb = pageBreakBefore ? '<w:pageBreakBefore/>' : '';
    return this.model.pageFlow ? `<w:p><w:pPr>${pbb}${FILLER_SPACING}${sectPr ?? ''}</w:pPr></w:p>` : `<w:p>${paragraphProperties({ pageBreakBefore, sectPr })}</w:p>`;
  }

  private paragraph(
    runs: readonly Inline[],
    props: ParagraphProperties,
    size?: number,
    drawings: ParagraphDrawings = {}
  ): string {
    const { shapes, pictures, extra: extraDrawings, leading: leadingDrawings } = drawings;
    const embedMetafile = (data: Uint8Array): string => this.relate(`${REL_BASE}/image`, this.state.addMetafile(data), false);
    const stacked = pictures?.map((picture) => ({
      z: picture.z ?? 0,
      draw: (height: number) => this.drawing({ imageId: picture.imageId, widthPt: picture.widthPt, heightPt: picture.heightPt, alt: picture.alt ?? '' }, height, picture.position, picture.shadow, { stackingHeight: height, crop: picture.crop, flipH: picture.flipH, flipV: picture.flipV }),
    }));
    let hanging = '';
    if (this.emitAnchoredShapes && shapes) {
      hanging = stacked?.length
        ? wordPageDrawingsXml(shapes, stacked, () => this.state.drawingId(), this.batchPageShapes, embedMetafile)
        : wordParagraphShapesXml(shapes, () => this.state.drawingId(), this.batchPageShapes, embedMetafile);
    }
    // A column of the page starts with a break in a paragraph of its own, as it would not take the space above the paragraph that follows it.
    const columnBreak = props.format?.columnBreakBefore ? `<w:p><w:pPr>${FILLER_SPACING}</w:pPr><w:r><w:br w:type="column"/></w:r></w:p>` : '';
    return `${columnBreak}<w:p>${paragraphProperties(props)}${leadingDrawings ?? ''}${hanging}${extraDrawings ?? ''}${this.runsXml(runs, size, props.style === 'Code')}</w:p>`;
  }

  // -------------------------------------------------------------------------------------------
  // Tables
  // -------------------------------------------------------------------------------------------

  private cellXml(cell: TableCellBlock, widthTwips: number, rowSpanContinues: boolean): string {
    if (!Number.isFinite(widthTwips)) throw new Error(`DOCX cell width is not a finite number: ${widthTwips}`);
    let props = `<w:tcW w:w="${widthTwips}" w:type="dxa"/>`;
    if (cell.colSpan > 1) props += `<w:gridSpan w:val="${cell.colSpan}"/>`;
    if (cell.continuation) props += '<w:vMerge/>';
    else if (rowSpanContinues) props += '<w:vMerge w:val="restart"/>';
    if (cell.shading) props += `<w:shd w:val="clear" w:color="auto" w:fill="${cell.shading}"/>`;
    if (cell.direction) props += `<w:textDirection w:val="${cell.direction}"/>`;
    let content = '';
    if (!cell.continuation) {
      const blocks = cell.header ? cellBlocks(cell).map((block) => (block.type === 'paragraph' ? { ...block, runs: block.runs.map((run) => ({ ...run, bold: true })) } : block)) : cellBlocks(cell);
      // Tables inside the cell are fitted to the cell, not the page.
      const outer = this.availableTwips;
      this.availableTwips = widthTwips;
      content = this.blocksXml(blocks);
      this.availableTwips = outer;
    }
    // A cell must hold at least one paragraph and end with one. A table that keeps its page sets the row heights of the page, so the
    // paragraph of an empty cell holds no height: at the default size it would make the row taller than the page's.
    if (!content.endsWith('</w:p>')) content += this.model.pageFlow ? `<w:p><w:pPr>${FILLER_SPACING}</w:pPr></w:p>` : '<w:p/>';
    return `<w:tc><w:tcPr>${props}</w:tcPr>${content}</w:tc>`;
  }

  private hasDirectionalCell(table: TableBlock): boolean {
    return table.rows.some((row) => row.some((cell) => cell.direction !== undefined));
  }

  private tableColumnWidths(table: TableBlock): number[] {
    const minColumnTwips = this.model.pageFlow ? MIN_PAGE_FLOW_COLUMN_TWIPS : MIN_TABLE_COLUMN_TWIPS;
    let widths = table.columnWidths.map((width) => Math.max(minColumnTwips, twips(width)));
    const total = widths.reduce((sum, width) => sum + width, 0);
    const clampToFlow = !(table.position !== undefined && this.hasDirectionalCell(table));
    if (clampToFlow && total > this.availableTwips && this.availableTwips > 0) widths = widths.map((width) => Math.max(minColumnTwips, Math.floor((width * this.availableTwips) / total)));
    return widths;
  }

  private tableXml(table: TableBlock, widths = this.tableColumnWidths(table)): string {
    const columns = table.columnWidths.length;
    const grid = widths.map((width) => `<w:gridCol w:w="${width}"/>`).join('');
    const rows = table.rows
      .map((row, rowIndex) => {
        let column = 0;
        const cells = row
          .map((cell) => {
            const span = Math.min(cell.colSpan, Math.max(1, columns - column));
            const width = widths.slice(column, column + span).reduce((sum, value) => sum + value, 0);
            column += span;
            return this.cellXml({ ...cell, colSpan: span }, width, cell.rowSpan > 1);
          })
          .join('');
        const header = rowIndex === 0 && row.some((cell) => cell.header);
        const height = table.rowHeights?.[rowIndex];
        const rowProperties = (height ? `<w:trHeight w:val="${twips(height)}" w:hRule="${this.model.pageFlow ? 'exact' : 'atLeast'}"/>` : '') + (header ? '<w:tblHeader/>' : '');
        return `<w:tr>${rowProperties ? `<w:trPr>${rowProperties}</w:trPr>` : ''}${cells}</w:tr>`;
      })
      .join('');
    const borders = table.bordered ? `<w:tblBorders>${tableBorders(table.border)}</w:tblBorders>` : '';
    // A table that keeps its page has no padding in its cells: the paragraphs are indented to where the page had their text.
    const padding = this.model.pageFlow ? 0 : DEFAULT_CELL_PADDING_TWIPS;
    const indent = table.indentPt && !table.position ? `<w:tblInd w:w="${twips(table.indentPt)}" w:type="dxa"/>` : '';
    const cellMar = this.hasDirectionalCell(table)
      ? '<w:top w:w="0" w:type="dxa"/><w:left w:w="0" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="0" w:type="dxa"/>'
      : `<w:left w:w="${padding}" w:type="dxa"/><w:right w:w="${padding}" w:type="dxa"/>`;
    const props = `<w:tblPr><w:tblW w:w="${widths.reduce((sum, value) => sum + value, 0)}" w:type="dxa"/>${indent}${borders}<w:tblLayout w:type="fixed"/><w:tblCellMar>${cellMar}</w:tblCellMar></w:tblPr>`;
    return `<w:tbl>${props}<w:tblGrid>${grid}</w:tblGrid>${rows}</w:tbl>`;
  }

  /** Slices a table to one chunk of rows, preserving the corresponding slice of `rowHeights`. */
  private tableChunk(table: TableBlock, rows: TableBlock['rows'], rowOffset: number): TableBlock {
    if (rows === table.rows) return table;
    return {
      ...table,
      rows,
      ...(table.rowHeights ? { rowHeights: table.rowHeights.slice(rowOffset, rowOffset + rows.length) } : {}),
    };
  }

  /**
   * A table set at a place on the page inside a DrawingML text box (`wp:anchor` with `wp:wrapNone`): unlike `w:tblpPr`, which always
   * wraps surrounding text in ECMA-376 and LibreOffice Writer, `wp:wrapNone` leaves the body flow untouched.
   */
  private tableDrawing(table: TableBlock, drawingId: number): string {
    const position = table.position!;
    const widths = this.tableColumnWidths(table);
    const totalTwips = widths.reduce((sum, value) => sum + value, 0);
    const widthEmu = Math.max(EMU_PER_POINT, Math.round((totalTwips / TWIPS_PER_POINT + POSITIONED_TABLE_WIDTH_SLACK_PT) * EMU_PER_POINT));
    const heightPt = table.rowHeights && table.rowHeights.length > 0 ? table.rowHeights.reduce((sum, value) => sum + value, 0) : table.rows.length * DEFAULT_TABLE_ROW_HEIGHT_PT;
    const heightEmu = Math.max(EMU_PER_POINT, Math.round((heightPt + POSITIONED_TABLE_HEIGHT_SLACK_PT) * EMU_PER_POINT));
    const chunks = chunkTableRows(table.rows, MAX_DOCX_TABLE_ROWS);
    let rowOffset = 0;
    const content = chunks
      .map((rows) => {
        const xml = `${this.tableXml(this.tableChunk(table, rows, rowOffset), widths)}${this.fillerParagraph()}`;
        rowOffset += rows.length;
        return xml;
      })
      .join('');
    return (
      `<w:r><w:drawing><wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="${drawingId}" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1">` +
      '<wp:simplePos x="0" y="0"/>' +
      `<wp:positionH relativeFrom="page"><wp:posOffset>${Math.round(position.x * EMU_PER_POINT)}</wp:posOffset></wp:positionH>` +
      `<wp:positionV relativeFrom="page"><wp:posOffset>${Math.round(position.y * EMU_PER_POINT)}</wp:posOffset></wp:positionV>` +
      `<wp:extent cx="${widthEmu}" cy="${heightEmu}"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:wrapNone/>` +
      `<wp:docPr id="${drawingId}" name="Table ${drawingId}"/><wp:cNvGraphicFramePr/>` +
      `<a:graphic><a:graphicData uri="${NS_WPS}"><wps:wsp><wps:cNvSpPr txBox="1"/>` +
      `<wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${widthEmu}" cy="${heightEmu}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></wps:spPr>` +
      `<wps:txbx><w:txbxContent>${content}</w:txbxContent></wps:txbx>` +
      '<wps:bodyPr lIns="0" tIns="0" rIns="0" bIns="0" wrap="square"><a:spAutoFit/></wps:bodyPr>' +
      '</wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing></w:r>'
    );
  }

  // -------------------------------------------------------------------------------------------
  // Blocks
  // -------------------------------------------------------------------------------------------

  /** The paragraphs and tables of `block`, one piece per element the schema holds at body level. */
  pieces(block: Block, quoted: boolean, nextIsTable: boolean, last: boolean, extraDrawings?: () => string, leadingDrawings?: () => string): Piece[] {
    const quoteStyle = quoted ? 'Quote' : undefined;
    switch (block.type) {
      case 'heading':
        return [
          {
            carriesSection: !block.format?.frame,
            render: (sectPr?: string) =>
              this.paragraph(block.runs, { style: `Heading${Math.min(block.level, HEADING_LEVELS)}`, rtl: block.rtl, shading: block.shading, format: block.format, sectPr }, block.size, { shapes: block.shapes, pictures: block.pictures, extra: extraDrawings?.(), leading: leadingDrawings?.() }),
          },
        ];
      case 'paragraph':
        return [
          {
            carriesSection: !block.format?.frame,
            render: (sectPr?: string) =>
              this.paragraph(block.runs, { style: quoteStyle, rtl: block.rtl, align: block.align, shading: block.shading, spacerPt: block.spacerPt, fixedSpacer: this.model.pageFlow === true, format: block.format, sectPr }, block.size, { shapes: block.shapes, pictures: block.pictures, extra: extraDrawings?.(), leading: leadingDrawings?.() }),
          },
        ];
      case 'list':
        return block.items.map((item) => ({
          carriesSection: !item.format?.frame,
          render: (sectPr?: string) =>
            this.paragraph(item.runs, { style: 'ListParagraph', numbering: { level: Math.min(item.level, LIST_LEVELS - 1), id: block.id }, rtl: item.rtl, format: item.format, sectPr }, item.size),
        }));
      case 'table': {
        const chunks = chunkTableRows(block.rows, MAX_DOCX_TABLE_ROWS);
        const pieces: Piece[] = [];
        // The gap the page had above the table is a paragraph of that height, as a table has no space above it of its own.
        if (block.beforePt && !block.position) pieces.push({ carriesSection: false, render: () => `<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="${twips(block.beforePt ?? 0)}" w:lineRule="exact"/></w:pPr></w:p>` });
        let rowOffset = 0;
        chunks.forEach((rows, chunkIndex) => {
          const chunk = this.tableChunk(block, rows, rowOffset);
          rowOffset += rows.length;
          pieces.push({ carriesSection: false, render: () => this.tableXml(chunk) });
          // Two tables never touch, and a container never ends with a table: Word needs a paragraph between and after.
          if (chunkIndex < chunks.length - 1 || nextIsTable || last) {
            pieces.push({ carriesSection: true, render: (sectPr?: string) => this.fillerParagraph(sectPr) });
          }
        });
        return pieces;
      }
      case 'image': {
        const media = this.state.media.get(block.imageId);
        if (!media) return [];
        return [
          {
            carriesSection: false,
            render: () => {
              const picture = this.drawing({ imageId: block.imageId, widthPt: block.widthPt, heightPt: block.heightPt, alt: block.alt ?? '' }, this.state.drawingId(), block.position, block.shadow, { crop: block.crop, flipH: block.flipH, flipV: block.flipV });
              // A picture set at its place on the page is held by a paragraph with no height, so the text flows as if it were not there.
              return block.position ? `<w:p><w:pPr>${FILLER_SPACING}</w:pPr>${picture}</w:p>` : `<w:p>${picture}</w:p>`;
            },
          },
        ];
      }
      case 'code':
        return block.text.split('\n').map((line) => ({
          carriesSection: true,
          render: (sectPr?: string) => this.paragraph([{ text: line, bold: false, italic: false, monospace: true }], { style: 'Code', sectPr }),
        }));
      case 'quote':
        return this.blockPieces(block.blocks, true);
      case 'rule':
        return [
          {
            carriesSection: true,
            render: (sectPr?: string) => this.paragraph([], { border: '<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="auto"/></w:pBdr>', sectPr }),
          },
        ];
      case 'pageBreak':
        return [{ carriesSection: false, render: () => '<w:p><w:r><w:br w:type="page"/></w:r></w:p>' }];
    }
  }

  private chunkPieces(chunk: readonly Block[], quoted: boolean, hasNextChunk: boolean, leadingBackground?: PageShape): Piece[] {
    const positioned: (ImageBlock | TableBlock)[] = [];
    const emitted: Block[] = [];
    for (const block of chunk) {
      if (block.type === 'image' && !this.state.media.has(block.imageId)) continue;
      if ((block.type === 'image' || block.type === 'table') && block.position) positioned.push(block);
      else emitted.push(block);
    }
    const drawLeading = leadingBackground && this.emitAnchoredShapes ? (): string => wordShapeAnchor(leadingBackground, this.state.drawingId()) : undefined;
    if (positioned.length === 0 && !drawLeading) {
      return emitted.flatMap((block, index) => this.pieces(block, quoted, emitted[index + 1]?.type === 'table', !hasNextChunk && index === emitted.length - 1));
    }
    const drawPositioned =
      positioned.length > 0
        ? (): string =>
            positioned
              .map((item) =>
                item.type === 'image'
                  ? this.drawing({ imageId: item.imageId, widthPt: item.widthPt, heightPt: item.heightPt, alt: item.alt ?? '' }, this.state.drawingId(), item.position, item.shadow, { crop: item.crop, flipH: item.flipH, flipV: item.flipV })
                  : this.tableDrawing(item, this.state.drawingId())
              )
              .join('')
        : undefined;
    const hostIndex = quoted ? -1 : emitted.findIndex((block) => (block.type === 'paragraph' || block.type === 'heading') && !block.format?.frame);
    const pieces = emitted.flatMap((block, index) => {
      const nextIsTable = emitted[index + 1]?.type === 'table';
      const lastInChunk = !hasNextChunk && hostIndex >= 0 && index === emitted.length - 1;
      return this.pieces(block, quoted, nextIsTable, lastInChunk, index === hostIndex ? drawPositioned : undefined, index === hostIndex ? drawLeading : undefined);
    });
    if (hostIndex < 0) {
      pieces.push({
        carriesSection: true,
        render: (sectPr?: string) => `<w:p><w:pPr>${FILLER_SPACING}${sectPr ?? ''}</w:pPr>${drawLeading?.() ?? ''}${drawPositioned?.() ?? ''}</w:p>`,
      });
    }
    return pieces;
  }

  blockPieces(blocks: readonly Block[], quoted = false, leadingBackground?: PageShape): Piece[] {
    const flat = unwrapOuterLayoutTables(blocks);
    const result: Piece[] = [];
    let chunkStart = 0;
    let pendingBg = leadingBackground;
    for (let i = 0; i < flat.length; i++) {
      if (flat[i].type === 'pageBreak') {
        if (i > chunkStart) {
          result.push(...this.chunkPieces(flat.slice(chunkStart, i), quoted, true, pendingBg));
          pendingBg = undefined;
        }
        result.push(...this.pieces(flat[i], quoted, flat[i + 1]?.type === 'table', i === flat.length - 1));
        chunkStart = i + 1;
      }
    }
    if (chunkStart < flat.length) {
      result.push(...this.chunkPieces(flat.slice(chunkStart), quoted, false, pendingBg));
    } else if (pendingBg && this.emitAnchoredShapes) {
      const bg = pendingBg;
      result.push({ carriesSection: true, render: (sectPr?: string) => `<w:p><w:pPr>${FILLER_SPACING}${sectPr ?? ''}</w:pPr>${wordShapeAnchor(bg, this.state.drawingId())}</w:p>` });
    }
    return result;
  }

  blocksXml(blocks: readonly Block[]): string {
    return this.blockPieces(blocks)
      .map((piece) => piece.render())
      .join('');
  }
}

/** Whether `block` holds a table at any depth (a quote around a table, or a table itself). */
function blockHoldsTable(block: Block): boolean {
  if (block.type === 'table') return true;
  if (block.type === 'quote') return block.blocks.some(blockHoldsTable);
  return false;
}

/** Splits tables with more than `maxRows` rows into consecutive `<w:tbl>` elements along non-merged row boundaries. */
function chunkTableRows(rows: TableBlock['rows'], maxRows: number): Array<TableBlock['rows']> {
  if (rows.length <= maxRows) return [rows];
  const chunks: Array<TableBlock['rows']> = [];
  let start = 0;
  while (start < rows.length) {
    let end = Math.min(rows.length, start + maxRows);
    while (end < rows.length && rows[end].some((cell) => cell.continuation)) end++;
    chunks.push(rows.slice(start, end));
    start = end;
  }
  return chunks;
}

function countTextLines(text: string, limit: number): number {
  let count = 1;
  let pos = 0;
  while (count <= limit) {
    const next = text.indexOf('\n', pos);
    if (next === -1) break;
    count += 1;
    pos = next + 1;
  }
  return count;
}

function countFlowParagraphs(blocks: readonly Block[], limit: number, seen = { count: 0 }): number {
  for (const block of blocks) {
    if (seen.count > limit) break;
    switch (block.type) {
      case 'list':
        seen.count += block.items.length;
        break;
      case 'code':
        seen.count += countTextLines(block.text, limit - seen.count);
        break;
      case 'quote':
        countFlowParagraphs(block.blocks, limit, seen);
        break;
      case 'table':
        for (const row of block.rows) {
          for (const cell of row) {
            if (!cell.continuation) countFlowParagraphs(cellBlocks(cell), limit, seen);
            if (seen.count > limit) break;
          }
          if (seen.count > limit) break;
        }
        break;
      default:
        seen.count += 1;
        break;
    }
  }
  return seen.count;
}

function countAnchoredShapesInBlocks(blocks: readonly Block[], limit: number): number {
  let count = 0;
  walkBlocks(blocks, (block) => {
    if (count > limit) return;
    if ((block.type === 'paragraph' || block.type === 'heading') && block.shapes) {
      count += block.shapes.length;
    }
  });
  return count;
}

function isOuterLayoutWrapper(block: Block): boolean {
  if (block.type !== 'table') return false;
  if (block.rows.some((row) => row.some((cell) => !cell.continuation && cellBlocks(cell).some(blockHoldsTable)))) {
    return true;
  }
  return (
    block.rows.length <= MAX_LAYOUT_TABLE_WRAPPER_ROWS &&
    block.rows.some((row) => row.some((cell) => !cell.continuation && countFlowParagraphs(cellBlocks(cell), MAX_LAYOUT_CELL_PARAGRAPHS) > MAX_LAYOUT_CELL_PARAGRAPHS))
  );
}

/**
 * Unwraps outer layout tables (tables whose cells hold nested tables, or few-row layout shells wrapping
 * hundreds of flowing paragraphs/code lines) into the blocks of their cells in row-major order, leaving
 * innermost data tables intact. LibreOffice Writer's table pagination (`SwTabFrm::Split`) stalls when a
 * multi-page `<w:tbl>` is nested inside a `<w:tc>` or one row spans hundreds of pages.
 */
function unwrapOuterLayoutTables(blocks: readonly Block[]): Block[] {
  const flat: Block[] = [];
  for (const block of blocks) {
    if (isOuterLayoutWrapper(block)) {
      for (const row of (block as TableBlock).rows) {
        for (const cell of row) {
          if (!cell.continuation) flat.push(...unwrapOuterLayoutTables(cellBlocks(cell)));
        }
      }
    } else if (block.type === 'quote') {
      flat.push({ ...block, blocks: unwrapOuterLayoutTables(block.blocks) });
    } else {
      flat.push(block);
    }
  }
  return flat;
}

/** Width of a border in eighths of a point (`w:sz`), at least the eighth ECMA-376 allows and at most 12 points. */
const BORDER_EIGHTHS_MIN = 2;
const BORDER_EIGHTHS_MAX = 96;
const BORDER_EIGHTHS_PER_POINT = 8;
const DEFAULT_BORDER = { color: '000000', widthPt: 0.5 };

/** The six border elements of a ruled table, in the colour and width its rules had in the source (black, half a point otherwise). */
function tableBorders(border: TableBlock['border']): string {
  const { color, widthPt } = border ?? DEFAULT_BORDER;
  const size = Math.min(BORDER_EIGHTHS_MAX, Math.max(BORDER_EIGHTHS_MIN, Math.round(widthPt * BORDER_EIGHTHS_PER_POINT)));
  return ['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map((side) => `<w:${side} w:val="single" w:sz="${size}" w:space="0" w:color="${color}"/>`).join('');
}

// ---------------------------------------------------------------------------------------------
// Notes, section properties and the package
// ---------------------------------------------------------------------------------------------

/**
 * References to the running header and footer parts; they come first in a section's properties. A section whose page shows no header
 * (or footer) points the default one at the empty part. A title page of its own (`w:titlePg` with first-page references) would do the
 * same for its first page, but the office suite copies the page description with its headers and footers once more for each such
 * section, which is 28 of the 33 seconds that a document of 312 such pages takes to print (`govdocs1-002086`).
 */
function furnitureReferences(section?: Section, hasHeader = false, hasFooter = false, headerRelId = HEADER_RELATIONSHIP_ID): string {
  const header = hasHeader ? `<w:headerReference w:type="default" r:id="${section?.omitsHeader ? BLANK_HEADER_RELATIONSHIP_ID : headerRelId}"/>` : '';
  const footer = hasFooter ? `<w:footerReference w:type="default" r:id="${section?.omitsFooter ? BLANK_FOOTER_RELATIONSHIP_ID : FOOTER_RELATIONSHIP_ID}"/>` : '';
  return header + footer;
}

function sectionProperties(
  model: DocumentModel,
  section: Section,
  first: boolean,
  hasHeader: boolean,
  hasFooter: boolean,
  headerRelId = HEADER_RELATIONSHIP_ID
): string {
  const width = twips(section.pageWidthPt !== undefined && Number.isFinite(section.pageWidthPt) && section.pageWidthPt > 0 ? section.pageWidthPt : model.pageWidthPt);
  const height = twips(section.pageHeightPt !== undefined && Number.isFinite(section.pageHeightPt) && section.pageHeightPt > 0 ? section.pageHeightPt : model.pageHeightPt);
  const { margins } = model;
  const orient = width > height ? ' w:orient="landscape"' : '';
  const columnSpace = section.columnGapPt !== undefined && Number.isFinite(section.columnGapPt) ? Math.max(0, twips(section.columnGapPt)) : DEFAULT_COLUMN_GAP_TWIPS;
  const columns = section.columns > 1 ? `<w:cols w:num="${section.columns}" w:space="${columnSpace}"/>` : '<w:cols w:space="720"/>';
  const type = first ? '' : `<w:type w:val="${section.breakType ?? 'continuous'}"/>`;
  const headerDist = section.omitsHeader ? 0 : twips(model.headerDistancePt ?? DEFAULT_FURNITURE_DISTANCE_PT);
  const footerDist = section.omitsFooter ? 0 : twips(model.footerDistancePt ?? DEFAULT_FURNITURE_DISTANCE_PT);
  return (
    `<w:sectPr>${furnitureReferences(section, hasHeader, hasFooter, headerRelId)}${type}<w:pgSz w:w="${width}" w:h="${height}"${orient}/>` +
    `<w:pgMar w:top="${twips(section.marginTopPt ?? margins.top)}" w:right="${twips(margins.right)}" w:bottom="${twips(margins.bottom)}" w:left="${twips(margins.left)}" w:header="${headerDist}" w:footer="${footerDist}" w:gutter="0"/>` +
    `${columns}</w:sectPr>`
  );
}

/** A header (`w:hdr`) or footer (`w:ftr`) part holding one paragraph per running line and optional anchored shapes. */
function furniturePartXml(
  tag: 'hdr' | 'ftr',
  lines: readonly Inline[][],
  shapes: readonly PageShape[],
  part: PartWriter,
  state: PackageState,
  pageFlow = false
): string {
  const shapesXml = shapes.length > 0 ? wordParagraphShapesXml(shapes, () => state.drawingId(), shapes.length > FURNITURE_SHAPE_BATCH_THRESHOLD) : '';
  const namespaces = shapes.length > 0 ? DOCUMENT_NAMESPACES : `xmlns:w="${NS_W}" xmlns:r="${NS_R}"`;
  if (lines.length === 0) {
    return `${XML_HEADER}<w:${tag} ${namespaces}><w:p><w:pPr>${FILLER_SPACING}</w:pPr>${shapesXml}</w:p></w:${tag}>`;
  }
  const renderLine = (runs: Inline[], index: number): string => {
    const draw = index === 0 ? shapesXml : '';
    if (!pageFlow) return `<w:p>${draw}${part.runsXml(runs)}</w:p>`;
    const sizes = runs.map((run) => run.sizePt).filter((size): size is number => size !== undefined && Number.isFinite(size) && size > 0);
    const maxSize = sizes.length > 0 ? Math.max(...sizes) : undefined;
    const pPr =
      maxSize !== undefined
        ? `<w:pPr><w:spacing w:before="0" w:after="0" w:line="${Math.max(FILLER_LINE_TWIPS, twips(maxSize * 1.15))}" w:lineRule="atLeast"/></w:pPr>`
        : '';
    return `<w:p>${pPr}${draw}${part.runsXml(runs)}</w:p>`;
  };
  return `${XML_HEADER}<w:${tag} ${namespaces}>${lines.map((runs, index) => renderLine(runs, index)).join('')}</w:${tag}>`;
}

const DOCUMENT_NAMESPACES = `xmlns:w="${NS_W}" xmlns:r="${NS_R}" xmlns:wp="${NS_WP}" xmlns:a="${NS_A}" xmlns:pic="${NS_PIC}" xmlns:wps="${NS_WPS}" xmlns:wpg="${NS_WPG}"`;

function notesXml(kind: 'footnote' | 'endnote', notes: readonly NoteDefinition[], part: PartWriter): string {
  const plural = `${kind}s`;
  const marker = kind === 'footnote' ? 'footnoteRef' : 'endnoteRef';
  let xml =
    `${XML_HEADER}<w:${plural} ${DOCUMENT_NAMESPACES}>` +
    `<w:${kind} w:type="separator" w:id="${FOOTNOTE_SEPARATOR_ID}"><w:p><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr><w:r><w:separator/></w:r></w:p></w:${kind}>` +
    `<w:${kind} w:type="continuationSeparator" w:id="${FOOTNOTE_CONTINUATION_ID}"><w:p><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr><w:r><w:continuationSeparator/></w:r></w:p></w:${kind}>`;
  let id = 0;
  for (const note of notes) {
    id += 1;
    // The note's own number leads its first paragraph.
    const reference = `<w:r><w:rPr><w:rStyle w:val="FootnoteReference"/></w:rPr><w:${marker}/></w:r><w:r><w:t xml:space="preserve"> </w:t></w:r>`;
    const [first, ...rest] = note.blocks;
    let body: string;
    if (first && first.type === 'paragraph') {
      body = `<w:p><w:pPr><w:pStyle w:val="FootnoteText"/></w:pPr>${reference}${part.runsXml(first.runs)}</w:p>${part.blocksXml(rest)}`;
    } else {
      body = `<w:p><w:pPr><w:pStyle w:val="FootnoteText"/></w:pPr>${reference}</w:p>${part.blocksXml(note.blocks)}`;
    }
    xml += `<w:${kind} w:id="${id}">${body}</w:${kind}>`;
  }
  return `${xml}</w:${plural}>`;
}

/** Notes get package-wide numbers in the order the body cites them. */
function numberNotes(model: DocumentModel, state: PackageState): { footnote: NoteDefinition[]; endnote: NoteDefinition[] } {
  const cited: { footnote: NoteDefinition[]; endnote: NoteDefinition[] } = { footnote: [], endnote: [] };
  const cite = (blocks: readonly Block[]): void => {
    walkRuns(blocks, (run) => {
      if (!run.note) return;
      const key = `${run.note.kind}:${run.note.id}`;
      if (state.noteNumbers.has(key)) return;
      const note = notesOf(model, run.note.kind).find((entry) => entry.id === run.note?.id);
      if (!note) return;
      cited[run.note.kind].push(note);
      state.noteNumbers.set(key, cited[run.note.kind].length);
    });
  };
  cite(bodyBlocks(model));
  // A note that cites another is numbered after the notes the body cites.
  for (let index = 0; index < cited.footnote.length; index += 1) cite(cited.footnote[index].blocks);
  return cited;
}

function documentLists(model: DocumentModel): ListBlock[] {
  const lists: ListBlock[] = [];
  const collect = (block: Block): void => {
    if (block.type === 'list') lists.push(block);
  };
  walkBlocks(bodyBlocks(model), collect);
  for (const note of [...(model.footnotes ?? []), ...(model.endnotes ?? [])]) walkBlocks(note.blocks, collect);
  return lists;
}

function shouldEmitAnchoredShapes(model: DocumentModel, maxAnchoredShapes: number | undefined): boolean {
  if (maxAnchoredShapes === undefined) return true;
  const extra =
    (model.pageHeaderShapes?.length ?? 0) +
    (model.pageFooterShapes?.length ?? 0) +
    model.sections.reduce((sum, s) => sum + (s.background ? 1 : 0), 0);
  return extra + countAnchoredShapesInBlocks(bodyBlocks(model), maxAnchoredShapes) <= maxAnchoredShapes;
}

function shouldBatchPageShapes(model: DocumentModel, emitAnchoredShapes: boolean): boolean {
  if (!emitAnchoredShapes) return false;
  let count = 0;
  walkBlocks(bodyBlocks(model), (block) => {
    if (count > PAGE_SHAPE_BATCH_THRESHOLD) return;
    if ((block.type === 'paragraph' || block.type === 'heading') && block.shapes) {
      for (const shape of block.shapes) {
        if (shape.pageRelative) count += 1;
        if (count > PAGE_SHAPE_BATCH_THRESHOLD) return;
      }
    }
  });
  return count > PAGE_SHAPE_BATCH_THRESHOLD;
}

interface SectionRenderContext {
  model: DocumentModel;
  state: PackageState;
  documentPart: PartWriter;
  furniturePart: PartWriter;
  uniformBg: string | null;
  emitAnchoredShapes: boolean;
  headerShapes: readonly PageShape[];
  hasHeader: boolean;
  hasFooter: boolean;
  extraHeaderParts: { id: string; target: string; xml: string }[];
  sectionHeaderRelId: Map<number, string>;
}

function renderDocumentSections(ctx: SectionRenderContext): string[] {
  const { model, state, documentPart, furniturePart, uniformBg, emitAnchoredShapes, headerShapes, hasHeader, hasFooter, extraHeaderParts, sectionHeaderRelId } = ctx;
  const bodyParts: string[] = [];
  // The pictures of a page that has shapes are written among them, in the order the page painted them (only where the shapes are written at all).
  const sections = model.pageFlow && emitAnchoredShapes ? setPicturesAmongShapes(model.sections) : model.sections;
  sections.forEach((section, sectionIndex) => {
    const widthPt = section.pageWidthPt !== undefined && Number.isFinite(section.pageWidthPt) && section.pageWidthPt > 0 ? section.pageWidthPt : model.pageWidthPt;
    documentPart.setAvailableTwips(twips(widthPt - model.margins.left - model.margins.right));
    const last = sectionIndex === model.sections.length - 1;
    let bodyBg: PageShape | undefined;
    if (uniformBg === null && emitAnchoredShapes && section.background) {
      // When a page carries a running header (text or shapes) and a per-page background, place the background first inside a
      // per-section header part so it stays behind both header content and body drawings in Writer and Word.
      if (hasHeader && !section.omitsHeader) {
        const bgIndex = extraHeaderParts.length + 1;
        const id = `rIdHeaderBg${bgIndex}`;
        const target = `headerBg${bgIndex}.xml`;
        const xml = furniturePartXml('hdr', model.pageHeader ?? [], [section.background, ...headerShapes], furniturePart, state, model.pageFlow === true);
        extraHeaderParts.push({ id, target, xml });
        sectionHeaderRelId.set(sectionIndex, id);
      } else {
        bodyBg = section.background;
      }
    }
    const hdrRelId = sectionHeaderRelId.get(sectionIndex) ?? HEADER_RELATIONSHIP_ID;
    const useContinuousBreak = continuousBreakAfterTextSection({ model, sections, prevIndex: sectionIndex - 1, next: section, hasHeader, hasFooter });
    const effectiveSection = useContinuousBreak ? { ...section, breakType: 'continuous' as const } : section;
    const sectPr = (): string => sectionProperties(model, effectiveSection, sectionIndex === 0, hasHeader, hasFooter, hdrRelId);
    const pieces = documentPart.blockPieces(section.blocks, false, bodyBg);
    pieces.forEach((piece, pieceIndex) => {
      const renderPiece = (sp?: string): string => {
        const xml = piece.render(sp);
        return pieceIndex === 0 && useContinuousBreak ? withPageBreakBefore(xml, FILLER_SPACING) : xml;
      };
      if (last || pieceIndex !== pieces.length - 1) bodyParts.push(renderPiece());
      else if (piece.carriesSection) bodyParts.push(renderPiece(sectPr()));
      else bodyParts.push(renderPiece(), documentPart.fillerParagraph(sectPr()));
    });
    if (pieces.length === 0) {
      if (!last) bodyParts.push(documentPart.fillerParagraph(sectPr(), useContinuousBreak));
      else if (useContinuousBreak) bodyParts.push(documentPart.fillerParagraph(undefined, true));
    }
    const next = sections[sectionIndex + 1];
    if (next && needsInitialContinuousBreakFix({ model, sections, prevIndex: sectionIndex, next, hasHeader, hasFooter }) && !samePageSize(model, section, next)) {
      // Size transitions require `nextPage` for `<w:pgSz>`, so close `<text:section>` with an empty continuous section first.
      bodyParts.push(documentPart.fillerParagraph(sectPr()));
    }
  });
  return bodyParts;
}

async function populatePackageMediaAndAnchors(model: DocumentModel, state: PackageState): Promise<void> {
  const used = new Set<number>();
  const collectUsed = (blocks: readonly Block[]): void => {
    walkBlocks(blocks, (block) => {
      if (block.type === 'image') used.add(block.imageId);
    });
    walkRuns(blocks, (run) => {
      if (run.image) used.add(run.image.imageId);
    });
  };
  collectUsed(bodyBlocks(model));
  for (const entry of [...(model.footnotes ?? []), ...(model.endnotes ?? [])]) collectUsed(entry.blocks);
  const images = imagesById(model);
  const usedImages = [...used].flatMap((id) => {
    const image = images.get(id);
    return image ? [image] : [];
  });
  if (usedImages.length > DOCX_WRITER_MAX_IMAGES) {
    throw new PayloadLimitError(`The document would embed more than ${DOCX_WRITER_MAX_IMAGES} pictures.`);
  }
  for (const [index, image] of usedImages.entries()) state.media.set(image.id, await prepareMedia(image, index));

  const collectAnchors = (blocks: readonly Block[]): void =>
    walkRuns(blocks, (run) => {
      if (run.anchor !== undefined) state.anchors.add(run.anchor);
    });
  collectAnchors(bodyBlocks(model));
  for (const entry of [...(model.footnotes ?? []), ...(model.endnotes ?? [])]) collectAnchors(entry.blocks);
}

function assembleDocxArchive(params: {
  model: DocumentModel;
  state: PackageState;
  title: string | undefined;
  language: string | undefined;
  document: string;
  documentPart: PartWriter;
  footnotePart: PartWriter;
  endnotePart: PartWriter;
  footnotes: string;
  endnotes: string;
  hasFootnotes: boolean;
  hasEndnotes: boolean;
  lists: ReturnType<typeof documentLists>;
  header: string;
  footer: string;
  hasHeader: boolean;
  hasFooter: boolean;
  extraHeaderParts: readonly { id: string; target: string; xml: string }[];
  blankFurniture: boolean;
  uniformBg: string | null;
}): Promise<Buffer> {
  const { model, state, title, language, hasFootnotes, hasEndnotes, lists, hasHeader, hasFooter, extraHeaderParts, blankFurniture, uniformBg } = params;
  const hasSettings = hasFootnotes || hasEndnotes || uniformBg !== null;
  const hasCore = Boolean(title || model.author || language);

  const zip = new ZipArchive();
  const add = (name: string, data: string | Uint8Array, compression?: 'STORE' | 'DEFLATE'): void => {
    zip.file(name, data, compression ? { createFolders: false, compression } : { createFolders: false });
  };
  add(
    '[Content_Types].xml',
    contentTypesXml({
      numbering: lists.length > 0,
      header: hasHeader,
      footer: hasFooter,
      extraHeaders: extraHeaderParts.map((part) => part.target),
      blankFurniture,
      settings: hasSettings,
      footnotes: hasFootnotes,
      endnotes: hasEndnotes,
      core: hasCore,
      mediaTypes: state.mediaTypes(),
    })
  );
  add(
    '_rels/.rels',
    relationshipsXml([
      { id: 'rId1', type: `${REL_BASE}/officeDocument`, target: 'word/document.xml', external: false },
      ...(hasCore ? [{ id: 'rId2', type: 'http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties', target: 'docProps/core.xml', external: false }] : []),
    ])
  );
  if (hasCore) add('docProps/core.xml', corePropertiesXml(title, model.author, language));
  const documentRelationships = buildDocumentRelationships({
    hasLists: lists.length > 0,
    hasSettings,
    hasFootnotes,
    hasEndnotes,
    hasHeader,
    hasFooter,
    extraHeaderParts,
    blankFurniture,
    partRelationships: params.documentPart.relationships,
  });
  add('word/_rels/document.xml.rels', relationshipsXml(documentRelationships));
  add('word/document.xml', params.document);
  add('word/styles.xml', stylesXml(model, language));
  if (lists.length > 0) add('word/numbering.xml', numberingXml(lists));
  if (hasSettings) add('word/settings.xml', settingsPartXml(uniformBg, hasFootnotes, hasEndnotes));
  if (hasHeader) add('word/header1.xml', params.header);
  extraHeaderParts.forEach((part) => add(`word/${part.target}`, part.xml));
  if (hasFooter) add('word/footer1.xml', params.footer);
  blankFurnitureParts(blankFurniture).forEach(([name, xml]) => add(name, xml));
  if (hasFootnotes) {
    add('word/footnotes.xml', params.footnotes);
    if (params.footnotePart.relationships.length > 0) add('word/_rels/footnotes.xml.rels', relationshipsXml(params.footnotePart.relationships));
  }
  if (hasEndnotes) {
    add('word/endnotes.xml', params.endnotes);
    if (params.endnotePart.relationships.length > 0) add('word/_rels/endnotes.xml.rels', relationshipsXml(params.endnotePart.relationships));
  }
  state.writeMedia(add);
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

/**
 * Writes the document as a DOCX package.
 * @throws PayloadLimitError when the document carries more pictures than DOCX_WRITER_MAX_IMAGES.
 * @throws UnsupportedOptionError when the requested language is not a BCP 47 tag.
 */
export async function documentToDocx(model: DocumentModel, options: DocxWriteOptions = {}): Promise<Buffer> {
  uniqueAnchors(model);
  const language = options.language !== undefined || model.language ? resolveLanguage(model, options.language) : undefined;
  const title = (model.title ?? options.title)?.trim();
  const state = new PackageState();

  await populatePackageMediaAndAnchors(model, state);
  const cited = numberNotes(model, state);

  const availableTwips = twips(model.pageWidthPt - model.margins.left - model.margins.right);
  const emitAnchoredShapes = shouldEmitAnchoredShapes(model, options.maxAnchoredShapes);
  const batchPageShapes = shouldBatchPageShapes(model, emitAnchoredShapes);
  const uniformBg = uniformSolidBackground(model);
  const headerShapes = emitAnchoredShapes ? (model.pageHeaderShapes ?? []) : [];
  const footerShapes = emitAnchoredShapes ? (model.pageFooterShapes ?? []) : [];
  const hasHeader = Boolean((model.pageHeader && model.pageHeader.length > 0) || headerShapes.length > 0);
  const hasFooter = Boolean((model.pageFooter && model.pageFooter.length > 0) || footerShapes.length > 0);
  const furniturePart = new PartWriter(model, state, availableTwips);
  const extraHeaderParts: { id: string; target: string; xml: string }[] = [];
  const sectionHeaderRelId = new Map<number, string>();
  const documentPart = new PartWriter(model, state, availableTwips, emitAnchoredShapes, batchPageShapes);
  const bodyParts = renderDocumentSections({
    model,
    state,
    documentPart,
    furniturePart,
    uniformBg,
    emitAnchoredShapes,
    headerShapes,
    hasHeader,
    hasFooter,
    extraHeaderParts,
    sectionHeaderRelId,
  });
  if (bodyParts.length === 0) bodyParts.push('<w:p/>');
  const finalIndex = Math.max(0, model.sections.length - 1);
  const finalSection = model.sections[finalIndex] ?? { columns: 1, blocks: [] };
  const renderedFinalSection = finalDocumentSection(model, finalIndex, finalSection, hasHeader, hasFooter);
  const finalHdrRelId = sectionHeaderRelId.get(finalIndex) ?? HEADER_RELATIONSHIP_ID;
  const documentBgXml = uniformBg !== null ? `<w:background w:color="${uniformBg}"/>` : '';
  const document =
    `${XML_HEADER}<w:document ${DOCUMENT_NAMESPACES}>${documentBgXml}` +
    `<w:body>${bodyParts.join('')}${sectionProperties(model, renderedFinalSection, model.sections.length <= 1, hasHeader, hasFooter, finalHdrRelId)}</w:body></w:document>`;

  const footnotePart = new PartWriter(model, state, availableTwips);
  const endnotePart = new PartWriter(model, state, availableTwips);
  const hasFootnotes = cited.footnote.length > 0;
  const hasEndnotes = cited.endnote.length > 0;
  const footnotes = hasFootnotes ? notesXml('footnote', cited.footnote, footnotePart) : '';
  const endnotes = hasEndnotes ? notesXml('endnote', cited.endnote, endnotePart) : '';
  const lists = documentLists(model);
  const header = hasHeader ? furniturePartXml('hdr', model.pageHeader ?? [], headerShapes, furniturePart, state, model.pageFlow === true) : '';
  const footer = hasFooter ? furniturePartXml('ftr', model.pageFooter ?? [], footerShapes, furniturePart, state, model.pageFlow === true) : '';

  return assembleDocxArchive({
    model,
    state,
    title,
    language,
    document,
    documentPart,
    footnotePart,
    endnotePart,
    footnotes,
    endnotes,
    hasFootnotes,
    hasEndnotes,
    lists,
    header,
    footer,
    hasHeader,
    hasFooter,
    extraHeaderParts,
    blankFurniture: omitsFurniture(model),
    uniformBg,
  });
}
