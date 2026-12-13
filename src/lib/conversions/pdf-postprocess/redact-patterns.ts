/**
 * Pattern, PII/strict preset matching, and bounding-box extraction for PDF content redaction.
 * Every matcher is strictly bounded and deterministic (no user regex execution; fixed linear-time checks).
 */
import { PdfPostprocessError, type PdfRedactPreset } from '../../types';
import { displayedSizePoints, type PdfPageFrame, pxToPdfUserSpace } from '../pdf-page-geometry';
import { runPdfTextJob } from '../pdf-text-geometry';
import type { OcrLineBlock, OcrResult } from '../ocr-pdf-combiner';

export const MAX_REDACT_PATTERNS = 100;
export const MAX_REDACT_PATTERN_CHARS = 256;
export const MAX_REDACT_PAGE_SCAN_CHARS = 2_097_152;
const SCAN_CHUNK_CHARS = 65_536;
const SCAN_CHUNK_OVERLAP = 4_096;
const SCAN_EDGE_GUARD = 64;

export interface PdfRedactionRect {
  x: number;
  y: number;
  width: number;
  height: number;
  /** True when the rect comes from a literal pattern/preset search rather than an explicit region box. */
  fromPattern?: boolean;
}

export interface TextMatchSpan {
  start: number;
  end: number;
  kind: string;
}

const EMAIL_PATTERN = /\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}\b/g;
const HTTP_SCHEME_PREFIX = /https?:\/\/\S*$/i;
const SSN_PATTERN = /(?<!\d)(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}(?!\d)/g;
const KR_RRN_PATTERN = /(?<!\d)(\d{2})(\d{2})(\d{2})-[1-8]\d{6}(?!\d)/g;
const CREDIT_CARD_PATTERN = /(?<!\d)\d(?:[\s-]?\d){12,18}(?!\d)/g;
const PHONE_PATTERN =
  /(?<![\d.])(?:\+\d{1,3}(?:[.-]\n|[\s.-])?)?(?:\(\d{2,4}\)|\d{2,4})(?:[.-]\n|[\s.-])\d{3,4}(?:[.-]\n|[\s.-])\d{4}(?!\d)/g;
const IBAN_PATTERN = /(?<![A-Za-z0-9])[A-Z]{2}\d{2}(?:[ \n]?[A-Z0-9]){11,30}(?![A-Za-z0-9])/g;
const IPV4_PATTERN = /(?<![\d.])(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?![\d.])/g;
const URL_CANDIDATE_PATTERN = /https?:\/\/[^\s"'<>()[\]]{1,1024}/gi;
const CREDENTIAL_OR_QUERY_URL = /^https?:\/\/(?:[^/?#\s]+:[^/?#\s]+@|[^?\s]+\?[^\s]+$)/i;

function isValidLuhn(digits: string): boolean {
  let sum = 0;
  let doubleDigit = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return false;
    if (doubleDigit) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    doubleDigit = !doubleDigit;
  }
  return sum % 10 === 0;
}

function isValidRrnDate(yy: number, mm: number, dd: number, genderDigit: number): boolean {
  if (mm < 1 || mm > 12 || dd < 1) return false;
  let century = 1900;
  if (genderDigit === 3 || genderDigit === 4 || genderDigit === 7 || genderDigit === 8) century = 2000;
  else if (genderDigit === 9 || genderDigit === 0) century = 1800;
  const year = century + yy;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return dd <= daysInMonth[mm - 1];
}

function isValidIban(candidate: string): boolean {
  const compact = candidate.replace(/\s+/g, '');
  if (compact.length < 15 || compact.length > 34) return false;
  const rearranged = compact.slice(4) + compact.slice(0, 4);
  let remainder = 0;
  for (let i = 0; i < rearranged.length; i++) {
    const code = rearranged.charCodeAt(i);
    if (code >= 48 && code <= 57) {
      remainder = (remainder * 10 + (code - 48)) % 97;
    } else if (code >= 65 && code <= 90) {
      const value = code - 55;
      remainder = (remainder * 100 + value) % 97;
    } else {
      return false;
    }
  }
  return remainder === 1;
}

function collectRegexMatches(
  text: string,
  pattern: RegExp,
  kind: string,
  matches: TextMatchSpan[],
  accept?: (match: RegExpExecArray) => boolean
): void {
  pattern.lastIndex = 0;
  let found: RegExpExecArray | null;
  while ((found = pattern.exec(text)) !== null) {
    if (!accept || accept(found)) {
      matches.push({ start: found.index, end: found.index + found[0].length, kind });
    }
    if (found.index === pattern.lastIndex) pattern.lastIndex++;
  }
}

function buildCollapsedWhitespaceView(text: string): { collapsed: string; origStart: number[]; origEnd: number[] } {
  const chars: string[] = [];
  const origStart: number[] = [];
  const origEnd: number[] = [];
  let i = 0;
  while (i < text.length) {
    if (/\s/.test(text[i])) {
      const wsStart = i;
      while (i < text.length && /\s/.test(text[i])) i++;
      chars.push(' ');
      origStart.push(wsStart);
      origEnd.push(i);
    } else {
      chars.push(text[i]);
      origStart.push(i);
      origEnd.push(i + 1);
      i++;
    }
  }
  return { collapsed: chars.join(''), origStart, origEnd };
}

function collectLiteralMatches(
  text: string,
  patterns: readonly string[],
  caseSensitive: boolean,
  matches: TextMatchSpan[]
): void {
  const haystack = caseSensitive ? text : text.toLowerCase();
  const hasWhitespacePattern = patterns.some((p) => /\s/.test(p));
  const collapsedView = hasWhitespacePattern ? buildCollapsedWhitespaceView(haystack) : null;

  for (const pat of patterns) {
    if (pat.length === 0) continue;
    const needle = caseSensitive ? pat : pat.toLowerCase();
    let from = 0;
    while (from <= haystack.length - needle.length) {
      const at = haystack.indexOf(needle, from);
      if (at < 0) break;
      matches.push({ start: at, end: at + pat.length, kind: 'pattern' });
      from = at + Math.max(1, needle.length);
    }

    // Match multi-word literal patterns across PDF line wraps (\n) or collapsed spacing.
    if (collapsedView && /\s/.test(needle)) {
      const collapsedNeedle = needle.replace(/\s+/g, ' ');
      if (collapsedNeedle.length > 0) {
        let cFrom = 0;
        while (cFrom <= collapsedView.collapsed.length - collapsedNeedle.length) {
          const cAt = collapsedView.collapsed.indexOf(collapsedNeedle, cFrom);
          if (cAt < 0) break;
          const start = collapsedView.origStart[cAt];
          const end = collapsedView.origEnd[cAt + collapsedNeedle.length - 1];
          matches.push({ start, end, kind: 'pattern' });
          cFrom = cAt + Math.max(1, collapsedNeedle.length);
        }
      }
    }
  }
}

function mergeOverlappingSpans(spans: TextMatchSpan[]): TextMatchSpan[] {
  if (spans.length <= 1) return spans;
  const sorted = [...spans].sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: TextMatchSpan[] = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    const prev = merged[merged.length - 1];
    const cur = sorted[i];
    if (cur.start <= prev.end) {
      if (cur.end > prev.end) prev.end = cur.end;
    } else {
      merged.push({ ...cur });
    }
  }
  return merged;
}

function scanChunkMatches(
  chunk: string,
  patterns: readonly string[],
  preset: PdfRedactPreset | undefined,
  caseSensitive: boolean
): TextMatchSpan[] {
  const matches: TextMatchSpan[] = [];
  if (patterns.length > 0) {
    collectLiteralMatches(chunk, patterns, caseSensitive, matches);
  }
  if (preset === 'pii' || preset === 'strict') {
    collectRegexMatches(chunk, EMAIL_PATTERN, 'email', matches, (m) => {
      const linePrefix = chunk.slice(Math.max(0, m.index - 256), m.index);
      const tokenStart = Math.max(linePrefix.lastIndexOf(' '), linePrefix.lastIndexOf('\t')) + 1;
      return !HTTP_SCHEME_PREFIX.test(linePrefix.slice(tokenStart));
    });
    collectRegexMatches(chunk, SSN_PATTERN, 'ssn', matches);
    collectRegexMatches(chunk, KR_RRN_PATTERN, 'kr-rrn', matches, (m) => {
      const yy = Number.parseInt(m[1], 10);
      const mm = Number.parseInt(m[2], 10);
      const dd = Number.parseInt(m[3], 10);
      const hyphenIdx = m[0].indexOf('-');
      const genderDigit = Number.parseInt(m[0][hyphenIdx + 1], 10);
      return isValidRrnDate(yy, mm, dd, genderDigit);
    });
    collectRegexMatches(chunk, CREDIT_CARD_PATTERN, 'credit-card', matches, (m) => {
      const digits = m[0].replace(/[\s-]/g, '');
      return digits.length >= 13 && digits.length <= 19 && isValidLuhn(digits);
    });
    collectRegexMatches(chunk, IBAN_PATTERN, 'iban', matches, (m) => isValidIban(m[0]));
    collectRegexMatches(chunk, PHONE_PATTERN, 'phone', matches, (m) => {
      const digits = m[0].replace(/\D/g, '');
      if (digits.length < 9 || digits.length > 15) return false;
      const before = chunk.slice(Math.max(0, m.index - 2), m.index);
      const after = chunk.slice(m.index + m[0].length, m.index + m[0].length + 2);
      // Do not match interior 3-group sub-slices of 4+-group tokens (cards, IBANs).
      if (/\d[\s.-]$/.test(before) || /^[\s.-]\d/.test(after)) return false;
      return !/^(?:19|20)\d{2}[-./](?:0[1-9]|1[0-2])[-./](?:0[1-9]|[12]\d|3[01])$/.test(m[0]);
    });
  }
  if (preset === 'strict') {
    collectRegexMatches(chunk, IPV4_PATTERN, 'ipv4', matches);
    collectRegexMatches(chunk, URL_CANDIDATE_PATTERN, 'url', matches, (m) => CREDENTIAL_OR_QUERY_URL.test(m[0]));
  }
  return matches;
}

/** Finds all literal `patterns` and preset (`pii`/`strict`) character spans inside `text` without silent truncation. */
export function findPatternMatchesInText(
  text: string,
  patterns: readonly string[],
  preset: PdfRedactPreset | undefined,
  caseSensitive: boolean
): TextMatchSpan[] {
  if (text.length > MAX_REDACT_PAGE_SCAN_CHARS) {
    throw new PdfPostprocessError(
      `PDF redaction failed: page text length (${text.length}) exceeds scan limit (${MAX_REDACT_PAGE_SCAN_CHARS}).`
    );
  }
  if (text.length <= SCAN_CHUNK_CHARS) {
    return mergeOverlappingSpans(scanChunkMatches(text, patterns, preset, caseSensitive));
  }

  const allMatches: TextMatchSpan[] = [];
  const step = SCAN_CHUNK_CHARS - SCAN_CHUNK_OVERLAP;
  for (let offset = 0; offset < text.length; offset += step) {
    const end = Math.min(text.length, offset + SCAN_CHUNK_CHARS);
    const chunk = text.slice(offset, end);
    const isFirst = offset === 0;
    const isLast = end === text.length;
    for (const m of scanChunkMatches(chunk, patterns, preset, caseSensitive)) {
      if ((isFirst || m.start >= SCAN_EDGE_GUARD) && (isLast || m.end <= chunk.length - SCAN_EDGE_GUARD)) {
        allMatches.push({ start: offset + m.start, end: offset + m.end, kind: m.kind });
      }
    }
    if (isLast) break;
  }
  return mergeOverlappingSpans(allMatches);
}

export interface PageWordSpan {
  start: number;
  end: number;
  word: OcrLineBlock['words'][number];
}

/** Joins `lineBlocks` into a full-page `\n`-separated string while recording exact UTF-16 word spans. */
export function buildPageLineBlocksText(lineBlocks: readonly OcrLineBlock[]): { text: string; spans: PageWordSpan[] } {
  const parts: string[] = [];
  const spans: PageWordSpan[] = [];
  let cursor = 0;
  for (let bIdx = 0; bIdx < lineBlocks.length; bIdx++) {
    if (bIdx > 0) {
      parts.push('\n');
      cursor += 1;
    }
    const block = lineBlocks[bIdx];
    if (block.words.length === 0) {
      if (block.text.length > 0) {
        const start = cursor;
        const end = start + block.text.length;
        parts.push(block.text);
        spans.push({ start, end, word: { text: block.text, bbox: block.bbox } });
        cursor = end;
      }
      continue;
    }
    for (let wIdx = 0; wIdx < block.words.length; wIdx++) {
      if (wIdx > 0) {
        parts.push(' ');
        cursor += 1;
      }
      const word = block.words[wIdx];
      const start = cursor;
      const end = start + word.text.length;
      parts.push(word.text);
      spans.push({ start, end, word });
      cursor = end;
    }
  }
  return { text: parts.join(''), spans };
}

/** Converts matched UTF-16 character spans into PDF user-space rects covering full containing word bboxes. */
export function rectsFromSpansMatches(
  spans: readonly PageWordSpan[],
  matches: readonly TextMatchSpan[],
  frame: PdfPageFrame,
  geo: OcrResult
): PdfRedactionRect[] {
  const rects: PdfRedactionRect[] = [];
  if (matches.length === 0 || spans.length === 0) return rects;

  const fallbackSize = displayedSizePoints(frame);
  const pageMetric = {
    frame,
    dpi: 72,
    widthPx: geo.imageWidth ?? fallbackSize.width,
    heightPx: geo.imageHeight ?? fallbackSize.height,
  };

  let spanCursor = 0;
  const usedSpans = new Set<number>();
  for (const match of matches) {
    while (spanCursor < spans.length && spans[spanCursor].end <= match.start) {
      spanCursor++;
    }
    for (let idx = spanCursor; idx < spans.length && spans[idx].start < match.end; idx++) {
      if (usedSpans.has(idx) || spans[idx].word.text.length === 0) continue;
      usedSpans.add(idx);
      const userRect = pxToPdfUserSpace(spans[idx].word.bbox, pageMetric);
      rects.push({
        x: userRect.x0,
        y: userRect.y0,
        width: userRect.x1 - userRect.x0,
        height: userRect.y1 - userRect.y0,
        fromPattern: true,
      });
    }
  }
  return rects;
}

export interface CollectPatternRectsInput {
  plainPdf: Buffer;
  patterns: readonly string[];
  preset: PdfRedactPreset | undefined;
  caseSensitive: boolean;
  pageFrames: readonly PdfPageFrame[];
  targetPages: readonly number[];
  signal?: AbortSignal;
}

/**
 * Extracts text geometry for `targetPages` of `plainPdf`, finds all pattern/preset matches across
 * full-page line-joined text (catching cross-line matches without 32 KiB truncation), and returns
 * exact PDF user-space redaction rects mapped per 1-based page number.
 */
export async function collectPatternRedactionRects(input: CollectPatternRectsInput): Promise<Map<number, PdfRedactionRect[]>> {
  const { plainPdf, patterns, preset, caseSensitive, pageFrames, targetPages, signal } = input;
  const result = new Map<number, PdfRedactionRect[]>();
  if ((patterns.length === 0 && preset === undefined) || targetPages.length === 0) {
    return result;
  }

  const textJob = await runPdfTextJob(
    plainPdf,
    {
      geometry: targetPages,
      densityThreshold: 1,
    },
    signal
  );

  for (const pageNumber of targetPages) {
    const geo = textJob.geometry.get(pageNumber);
    const frame = pageFrames[pageNumber - 1];
    if (!geo || !frame || !geo.lineBlocks || geo.lineBlocks.length === 0) continue;
    const { text, spans } = buildPageLineBlocksText(geo.lineBlocks);
    const matches = findPatternMatchesInText(text, patterns, preset, caseSensitive);
    if (matches.length === 0) continue;
    const pageRects = rectsFromSpansMatches(spans, matches, frame, geo);
    if (pageRects.length > 0) result.set(pageNumber, pageRects);
  }
  return result;
}
