import type { DocumentModel, Section } from './model';

const TWIPS_PER_POINT = 20;
const toTwips = (points: number): number => Math.round(points * TWIPS_PER_POINT);

function resolvedDimension(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback;
}

/** Whether two sections share identical page dimensions at OOXML twip precision. */
export function samePageSize(model: DocumentModel, a: Section, b: Section): boolean {
  const aw = resolvedDimension(a.pageWidthPt, model.pageWidthPt);
  const bw = resolvedDimension(b.pageWidthPt, model.pageWidthPt);
  const ah = resolvedDimension(a.pageHeightPt, model.pageHeightPt);
  const bh = resolvedDimension(b.pageHeightPt, model.pageHeightPt);
  return toTwips(aw) === toTwips(bw) && toTwips(ah) === toTwips(bh);
}

export interface ContinuousBreakQuery {
  model: DocumentModel;
  sections: readonly Section[];
  prevIndex: number;
  next: Section;
  hasHeader: boolean;
  hasFooter: boolean;
}

/**
 * LibreOffice Writer fails to switch off the initial `Standard` page style's header/footer on the first `nextPage` section when a
 * non-first `continuous` `<text:section>` ends page 1 (`govdocs1-000839`). Once a `nextPage` break has already occurred, Writer switches
 * master pages cleanly (`govdocs1-000325`, `000262`, `001385`). Before the first `nextPage`, matching-size transitions emit `continuous`
 * with `<w:pageBreakBefore/>`; size-changing transitions keep `nextPage` after a closing `continuous` filler paragraph.
 */
export function needsInitialContinuousBreakFix(query: ContinuousBreakQuery): boolean {
  const { model, sections, prevIndex, next, hasHeader, hasFooter } = query;
  if (prevIndex <= 0) return false;
  const prev = sections[prevIndex];
  if ((prev.breakType ?? 'continuous') !== 'continuous' || next.breakType !== 'nextPage') return false;
  for (let i = 1; i <= prevIndex; i++) {
    if (sections[i].breakType === 'nextPage') return false;
  }
  const headerChanges = hasHeader && Boolean(next.omitsHeader) !== Boolean(prev.omitsHeader);
  const footerChanges = hasFooter && Boolean(next.omitsFooter) !== Boolean(prev.omitsFooter);
  return headerChanges || footerChanges || next.marginTopPt !== prev.marginTopPt || !samePageSize(model, prev, next);
}

export function continuousBreakAfterTextSection(query: ContinuousBreakQuery): boolean {
  return needsInitialContinuousBreakFix(query) && samePageSize(query.model, query.sections[query.prevIndex], query.next);
}

/** Inserts `<w:pageBreakBefore/>` into the opening paragraph in schema order, or prepends a filler break before a leading table. */
export function withPageBreakBefore(pieceXml: string, fillerSpacing: string): string {
  if (!pieceXml.startsWith('<w:p>')) {
    return `<w:p><w:pPr><w:pageBreakBefore/>${fillerSpacing}</w:pPr></w:p>${pieceXml}`;
  }
  if (!pieceXml.startsWith('<w:p><w:pPr>')) {
    return `<w:p><w:pPr><w:pageBreakBefore/></w:pPr>${pieceXml.slice('<w:p>'.length)}`;
  }
  const pPrEnd = pieceXml.indexOf('</w:pPr>');
  const pPr = pieceXml.slice('<w:p><w:pPr>'.length, pPrEnd);
  const match = /^(?:<w:pStyle[^/]*\/>|<w:keepNext[^/]*\/>|<w:keepLines[^/]*\/>)*/.exec(pPr);
  const insertAt = '<w:p><w:pPr>'.length + (match?.[0].length ?? 0);
  return `${pieceXml.slice(0, insertAt)}<w:pageBreakBefore/>${pieceXml.slice(insertAt)}`;
}

export function finalDocumentSection(
  model: DocumentModel,
  finalIndex: number,
  finalSection: Section,
  hasHeader: boolean,
  hasFooter: boolean
): Section {
  return continuousBreakAfterTextSection({
    model,
    sections: model.sections,
    prevIndex: finalIndex - 1,
    next: finalSection,
    hasHeader,
    hasFooter,
  })
    ? { ...finalSection, breakType: 'continuous' as const }
    : finalSection;
}
