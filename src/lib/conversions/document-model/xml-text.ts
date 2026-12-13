import { reportConversionWarning } from '../conversion-warnings';
import { escapeXml10 } from '../../text/escape';

/**
 * Text for XML 1.0 parts (DOCX, ODT, EPUB, HTML as XHTML). The Char production of the XML 1.0 specification allows tab, line
 * feed, carriage return, U+0020 to U+D7FF, U+E000 to U+FFFD and the supplementary planes. Anything else makes the part
 * ill-formed, so it is not written, and the document is not refused for it (policy 55):
 *   - a line tabulation (U+000B) or form feed (U+000C) separates lines or pages, so it becomes a line feed and the words
 *     on either side stay apart;
 *   - any other control code (U+0000 to U+001F other than tab, line feed and carriage return) has no glyph and no meaning
 *     in the document, so it is dropped, as the PDF writers drop controls;
 *   - a lone surrogate, U+FFFE and U+FFFF stand for a character that was lost before the writer, so each becomes U+FFFD
 *     and the conversion reports it: one line for every lone surrogate, one each for U+FFFE and U+FFFF (policy 7).
 */

const SURROGATE_FIRST = 0xd800;
const SURROGATE_LAST = 0xdfff;
const XML_BMP_LOW_START = 0x20;
const REPLACEMENT_CHARACTER = '\uFFFD';
const HEX_RADIX = 16;
const CODE_POINT_HEX_WIDTH = 4;

/**
 * U+FFFD for a lone surrogate, U+FFFE or U+FFFF, reported. Lone surrogates share one line, so a text of many distinct ones
 * cannot fill the warning lines of the conversion.
 */
function replaceUnwritable(codePoint: number): string {
  const surrogate = codePoint >= SURROGATE_FIRST && codePoint <= SURROGATE_LAST;
  const what = surrogate
    ? 'a lone surrogate'
    : `U+${codePoint.toString(HEX_RADIX).toUpperCase().padStart(CODE_POINT_HEX_WIDTH, '0')}`;
  reportConversionWarning(`Replaced ${what} with U+FFFD: XML 1.0 cannot carry this code point (a lone surrogate or a noncharacter).`);
  return REPLACEMENT_CHARACTER;
}

/** Escapes text for element content and double-quoted attributes under XML 1.0 sanitization rules (policy 55). */
export function escapeXmlText(text: string): string {
  return escapeXml10(text, {
    escapeApostrophe: false,
    mapLineControlsToLf: true,
    onDisallowedCodeUnit: (codeUnit) => (codeUnit < XML_BMP_LOW_START ? '' : replaceUnwritable(codeUnit)),
  });
}
