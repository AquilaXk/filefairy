import { escapeXmlText } from './xml-text';
import type { DocumentModel, ListBlock, ListLevelFormat } from './model';

export const NS_W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
export const NS_R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
export const REL_BASE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
export const XML_HEADER = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

export const HEADER_RELATIONSHIP_ID = 'rIdHeader1';
export const FOOTER_RELATIONSHIP_ID = 'rIdFooter1';
export const BLANK_HEADER_RELATIONSHIP_ID = 'rIdHeader2';
export const BLANK_FOOTER_RELATIONSHIP_ID = 'rIdFooter2';

export const FOOTNOTE_SEPARATOR_ID = -1;
export const FOOTNOTE_CONTINUATION_ID = 0;

export const FILLER_LINE_TWIPS = 20;
export const FILLER_SPACING = `<w:spacing w:before="0" w:after="0" w:line="${FILLER_LINE_TWIPS}" w:lineRule="exact"/>`;

const HALF_POINTS = 2;
export const HEADING_LEVELS = 6;
export const LIST_LEVELS = 9;
const LIST_INDENT_TWIPS = 720;
const LIST_HANGING_TWIPS = 360;
const DEFAULT_HEADING_SCALE = [1.6, 1.35, 1.2, 1.1, 1, 1];
const BULLET_CYCLE = ['•', '◦', '▪'];
const MONOSPACE_FONT = 'Courier New';

const FONT_BY_FAMILY: Record<DocumentModel['bodyFont'], string> = {
  serif: 'Times New Roman',
  sans: 'Arial',
  monospace: 'Courier New',
};

const EAST_ASIAN_FONTS: ReadonlyMap<string, string> = new Map([
  ['ko', 'Malgun Gothic'],
  ['ja', 'Yu Mincho'],
  ['zh', 'SimSun'],
]);

const NUMBER_FORMATS: Record<ListLevelFormat['kind'], string> = {
  bullet: 'bullet',
  decimal: 'decimal',
  lowerLetter: 'lowerLetter',
  upperLetter: 'upperLetter',
  lowerRoman: 'lowerRoman',
  upperRoman: 'upperRoman',
};

export interface Relationship {
  id: string;
  type: string;
  target: string;
  external: boolean;
}

export const attr = (value: string | number): string => escapeXmlText(String(value));

function levelText(format: ListLevelFormat, level: number): string {
  if (format.kind === 'bullet') return format.glyph || BULLET_CYCLE[level % BULLET_CYCLE.length];
  const counter = `%${level + 1}`;
  if (format.punctuation === 'both') return `(${counter})`;
  return format.punctuation === 'paren' ? `${counter})` : `${counter}.`;
}

function levelFormatFor(list: ListBlock, level: number): ListLevelFormat {
  return list.levels[level] ?? list.levels[list.levels.length - 1] ?? { kind: 'bullet', punctuation: 'dot', glyph: BULLET_CYCLE[0] };
}

/** First counter value each level shows, so a list that begins at 5 keeps its numbers. */
function startValues(list: ListBlock): number[] {
  const starts: number[] = [];
  for (const item of list.items) if (starts[item.level] === undefined) starts[item.level] = Math.max(1, item.value);
  return starts;
}

export function numberingXml(lists: ListBlock[]): string {
  const abstracts = lists
    .map((list) => {
      const starts = startValues(list);
      const levels = Array.from({ length: LIST_LEVELS }, (_, level) => {
        const format = levelFormatFor(list, level);
        const bullet = format.kind === 'bullet';
        const start = bullet ? 1 : (starts[level] ?? 1);
        const indent = LIST_INDENT_TWIPS * (level + 1);
        return (
          `<w:lvl w:ilvl="${level}"><w:start w:val="${start}"/><w:numFmt w:val="${bullet ? 'bullet' : (format.format ?? NUMBER_FORMATS[format.kind])}"/>` +
          `<w:lvlText w:val="${attr(levelText(format, level))}"/><w:lvlJc w:val="left"/>` +
          `<w:pPr><w:ind w:left="${indent}" w:hanging="${LIST_HANGING_TWIPS}"/></w:pPr>` +
          (bullet ? '<w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="Arial" w:hint="default"/></w:rPr>' : '') +
          '</w:lvl>'
        );
      }).join('');
      return `<w:abstractNum w:abstractNumId="${list.id}"><w:multiLevelType w:val="hybridMultilevel"/>${levels}</w:abstractNum>`;
    })
    .join('');
  const nums = lists.map((list) => `<w:num w:numId="${list.id}"><w:abstractNumId w:val="${list.id}"/></w:num>`).join('');
  return `${XML_HEADER}<w:numbering xmlns:w="${NS_W}">${abstracts}${nums}</w:numbering>`;
}

export function stylesXml(model: DocumentModel, language: string | undefined): string {
  const font = FONT_BY_FAMILY[model.bodyFont];
  const size = Math.round(model.bodySize * HALF_POINTS);
  const base = language?.split('-')[0];
  const eastAsia = base ? EAST_ASIAN_FONTS.get(base) : undefined;
  const eastFont = eastAsia ?? font;
  const lang = language ? `<w:lang w:val="${attr(language)}"${eastAsia ? ` w:eastAsia="${attr(language)}"` : ''}/>` : '<w:lang w:val="en-US" w:eastAsia="zh-CN" w:bidi="ar-SA"/>';
  const headings = Array.from({ length: HEADING_LEVELS }, (_, index) => {
    const points = model.headingSizes[index] ?? model.bodySize * DEFAULT_HEADING_SCALE[index];
    const level = index + 1;
    return (
      `<w:style w:type="paragraph" w:styleId="Heading${level}"><w:name w:val="heading ${level}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:uiPriority w:val="9"/><w:qFormat/>` +
      `<w:pPr><w:keepNext/><w:spacing w:before="240" w:after="120"/><w:outlineLvl w:val="${index}"/></w:pPr>` +
      `<w:rPr>${model.pageFlow ? '' : '<w:b/><w:bCs/>'}<w:sz w:val="${Math.round(points * HALF_POINTS)}"/><w:szCs w:val="${Math.round(points * HALF_POINTS)}"/></w:rPr></w:style>`
    );
  }).join('');
  return (
    `${XML_HEADER}<w:styles xmlns:w="${NS_W}"><w:docDefaults><w:rPrDefault><w:rPr>` +
    `<w:rFonts w:ascii="${font}" w:hAnsi="${font}" w:eastAsia="${eastFont}" w:cs="${font}"/><w:sz w:val="${size}"/><w:szCs w:val="${size}"/>${lang}` +
    `</w:rPr></w:rPrDefault><w:pPrDefault><w:pPr>${model.pageFlow ? '<w:spacing w:after="0" w:line="240" w:lineRule="auto"/>' : '<w:spacing w:after="120" w:line="259" w:lineRule="auto"/>'}</w:pPr></w:pPrDefault></w:docDefaults>` +
    '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>' +
    '<w:style w:type="character" w:default="1" w:styleId="DefaultParagraphFont"><w:name w:val="Default Paragraph Font"/><w:uiPriority w:val="1"/><w:semiHidden/></w:style>' +
    headings +
    `<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:uiPriority w:val="34"/><w:qFormat/><w:pPr><w:spacing w:after="40"/>${model.pageFlow ? '' : '<w:contextualSpacing/>'}</w:pPr></w:style>` +
    '<w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/><w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:ind w:left="720" w:right="720"/></w:pPr><w:rPr><w:i/></w:rPr></w:style>' +
    `<w:style w:type="paragraph" w:styleId="Code"><w:name w:val="Code"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:after="0"/></w:pPr><w:rPr><w:rFonts w:ascii="${MONOSPACE_FONT}" w:hAnsi="${MONOSPACE_FONT}" w:cs="${MONOSPACE_FONT}"/><w:sz w:val="20"/></w:rPr></w:style>` +
    '<w:style w:type="paragraph" w:styleId="FootnoteText"><w:name w:val="footnote text"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr><w:rPr><w:sz w:val="20"/></w:rPr></w:style>' +
    '<w:style w:type="character" w:styleId="FootnoteReference"><w:name w:val="footnote reference"/><w:basedOn w:val="DefaultParagraphFont"/><w:rPr><w:vertAlign w:val="superscript"/></w:rPr></w:style>' +
    '<w:style w:type="character" w:styleId="Hyperlink"><w:name w:val="Hyperlink"/><w:basedOn w:val="DefaultParagraphFont"/><w:rPr><w:color w:val="0563C1"/><w:u w:val="single"/></w:rPr></w:style>' +
    '</w:styles>'
  );
}

/** Whether a section shows no running header or footer although the document has them: its first page points at an empty part. */
export function omitsFurniture(model: DocumentModel): boolean {
  return model.sections.some((section) => section.omitsHeader === true || section.omitsFooter === true);
}

export function blankFurnitureRelationships(blank: boolean): Relationship[] {
  if (!blank) return [];
  return [
    { id: BLANK_HEADER_RELATIONSHIP_ID, type: `${REL_BASE}/header`, target: 'header2.xml', external: false },
    { id: BLANK_FOOTER_RELATIONSHIP_ID, type: `${REL_BASE}/footer`, target: 'footer2.xml', external: false },
  ];
}

/** The empty header and footer parts that the first pages of the sections that omit them point at. */
export function blankFurnitureParts(blank: boolean): [string, string][] {
  if (!blank) return [];
  const empty = `<w:p><w:pPr>${FILLER_SPACING}</w:pPr></w:p>`;
  return [
    ['word/header2.xml', `${XML_HEADER}<w:hdr xmlns:w="${NS_W}" xmlns:r="${NS_R}">${empty}</w:hdr>`],
    ['word/footer2.xml', `${XML_HEADER}<w:ftr xmlns:w="${NS_W}" xmlns:r="${NS_R}">${empty}</w:ftr>`],
  ];
}

/**
 * Returns the uppercase 6-hex colour when every page-starting section shares the exact same full-page opaque solid
 * background (allowing native `<w:background>` + `<w:displayBackgroundShape/>`), or null when pages differ or use gradients/patterns.
 */
export function uniformSolidBackground(model: DocumentModel): string | null {
  const pageStarts = model.sections.filter((section, index) => index === 0 || section.breakType === 'nextPage');
  if (pageStarts.length === 0) return null;
  let shared: string | null = null;
  for (const section of pageStarts) {
    const bg = section.background;
    if (!bg || bg.kind !== 'rect' || !bg.fill || bg.gradient || bg.pattern || bg.stroke || (bg.alpha ?? 1) < 0.99) return null;
    if (!/^[0-9A-Fa-f]{6}$/.test(bg.fill)) return null;
    const pageW = section.pageWidthPt ?? model.pageWidthPt;
    const pageH = section.pageHeightPt ?? model.pageHeightPt;
    if (bg.x > 1 || bg.y > 1 || bg.width < pageW - 2 || bg.height < pageH - 2) return null;
    const color = bg.fill.toUpperCase();
    if (shared === null) shared = color;
    else if (shared !== color) return null;
  }
  return shared;
}

export function relationshipsXml(relationships: readonly Relationship[]): string {
  const items = relationships.map(
    (rel) => `<Relationship Id="${rel.id}" Type="${rel.type}" Target="${attr(rel.target)}"${rel.external ? ' TargetMode="External"' : ''}/>`
  );
  return `${XML_HEADER}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items.join('')}</Relationships>`;
}

export function contentTypesXml(parts: {
  numbering: boolean;
  header: boolean;
  footer: boolean;
  extraHeaders: readonly string[];
  blankFurniture: boolean;
  settings: boolean;
  footnotes: boolean;
  endnotes: boolean;
  core: boolean;
  mediaTypes: Map<string, string>;
}): string {
  const defaults = [
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
    '<Default Extension="xml" ContentType="application/xml"/>',
    ...[...parts.mediaTypes].map(([extension, mime]) => `<Default Extension="${extension}" ContentType="${mime}"/>`),
  ];
  const wordml = 'application/vnd.openxmlformats-officedocument.wordprocessingml';
  const overrides = [
    `<Override PartName="/word/document.xml" ContentType="${wordml}.document.main+xml"/>`,
    `<Override PartName="/word/styles.xml" ContentType="${wordml}.styles+xml"/>`,
    ...(parts.numbering ? [`<Override PartName="/word/numbering.xml" ContentType="${wordml}.numbering+xml"/>`] : []),
    ...(parts.settings ? [`<Override PartName="/word/settings.xml" ContentType="${wordml}.settings+xml"/>`] : []),
    ...(parts.header ? [`<Override PartName="/word/header1.xml" ContentType="${wordml}.header+xml"/>`] : []),
    ...parts.extraHeaders.map((name) => `<Override PartName="/word/${name}" ContentType="${wordml}.header+xml"/>`),
    ...(parts.footer ? [`<Override PartName="/word/footer1.xml" ContentType="${wordml}.footer+xml"/>`] : []),
    ...(parts.blankFurniture ? [`<Override PartName="/word/header2.xml" ContentType="${wordml}.header+xml"/>`, `<Override PartName="/word/footer2.xml" ContentType="${wordml}.footer+xml"/>`] : []),
    ...(parts.footnotes ? [`<Override PartName="/word/footnotes.xml" ContentType="${wordml}.footnotes+xml"/>`] : []),
    ...(parts.endnotes ? [`<Override PartName="/word/endnotes.xml" ContentType="${wordml}.endnotes+xml"/>`] : []),
    ...(parts.core ? ['<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>'] : []),
  ];
  return `${XML_HEADER}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">${defaults.join('')}${overrides.join('')}</Types>`;
}

export function settingsPartXml(uniformBg: string | null, hasFootnotes: boolean, hasEndnotes: boolean): string {
  return (
    `${XML_HEADER}<w:settings xmlns:w="${NS_W}"><w:defaultTabStop w:val="720"/>` +
    (uniformBg !== null ? '<w:displayBackgroundShape/>' : '') +
    (hasFootnotes ? `<w:footnotePr><w:footnote w:id="${FOOTNOTE_SEPARATOR_ID}"/><w:footnote w:id="${FOOTNOTE_CONTINUATION_ID}"/></w:footnotePr>` : '') +
    (hasEndnotes ? `<w:endnotePr><w:endnote w:id="${FOOTNOTE_SEPARATOR_ID}"/><w:endnote w:id="${FOOTNOTE_CONTINUATION_ID}"/></w:endnotePr>` : '') +
    '</w:settings>'
  );
}

export function corePropertiesXml(title: string | undefined, author: string | undefined, language: string | undefined): string {
  const created = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  return (
    `${XML_HEADER}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">` +
    (title ? `<dc:title>${escapeXmlText(title)}</dc:title>` : '') +
    (author ? `<dc:creator>${escapeXmlText(author)}</dc:creator>` : '') +
    (language ? `<dc:language>${escapeXmlText(language)}</dc:language>` : '') +
    `<dcterms:created xsi:type="dcterms:W3CDTF">${created}</dcterms:created></cp:coreProperties>`
  );
}

export function buildDocumentRelationships(opts: {
  hasLists: boolean;
  hasSettings: boolean;
  hasFootnotes: boolean;
  hasEndnotes: boolean;
  hasHeader: boolean;
  hasFooter: boolean;
  extraHeaderParts: readonly { id: string; target: string }[];
  blankFurniture: boolean;
  partRelationships: readonly Relationship[];
}): Relationship[] {
  return [
    { id: 'rIdStyles', type: `${REL_BASE}/styles`, target: 'styles.xml', external: false },
    ...(opts.hasLists ? [{ id: 'rIdNumbering', type: `${REL_BASE}/numbering`, target: 'numbering.xml', external: false }] : []),
    ...(opts.hasSettings ? [{ id: 'rIdSettings', type: `${REL_BASE}/settings`, target: 'settings.xml', external: false }] : []),
    ...(opts.hasFootnotes ? [{ id: 'rIdFootnotes', type: `${REL_BASE}/footnotes`, target: 'footnotes.xml', external: false }] : []),
    ...(opts.hasEndnotes ? [{ id: 'rIdEndnotes', type: `${REL_BASE}/endnotes`, target: 'endnotes.xml', external: false }] : []),
    ...(opts.hasHeader ? [{ id: HEADER_RELATIONSHIP_ID, type: `${REL_BASE}/header`, target: 'header1.xml', external: false }] : []),
    ...opts.extraHeaderParts.map((part) => ({ id: part.id, type: `${REL_BASE}/header`, target: part.target, external: false })),
    ...(opts.hasFooter ? [{ id: FOOTER_RELATIONSHIP_ID, type: `${REL_BASE}/footer`, target: 'footer1.xml', external: false }] : []),
    ...blankFurnitureRelationships(opts.blankFurniture),
    ...opts.partRelationships,
  ];
}
