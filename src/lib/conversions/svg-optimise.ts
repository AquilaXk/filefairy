import { ConversionFailedError, PayloadLimitError } from '../types';

/**
 * Clean-room bounded lossless SVG optimizer.
 * Strips XML comments, `<metadata>` blocks, editor-only namespaces (`inkscape:`, `sodipodi:`,
 * `illustrator:`, `sketch:`), empty `<defs/>`, redundant inter-tag whitespace, and excess float
 * precision in geometry attributes while leaving `<text>`, `<tspan>`, `<pre>`, `<style>`, `<script>`,
 * CDATA, and `viewBox` intact. Never returns a buffer larger than the input.
 */

export const MAX_SVG_OPTIMIZE_BYTES = 16 * 1024 * 1024;

const EDITOR_PREFIXES = ['inkscape', 'sodipodi', 'illustrator', 'sketch'] as const;
const EDITOR_NAMESPACE_SUFFIXES = new Set([
  'www.inkscape.org/namespaces/inkscape',
  'sodipodi.sourceforge.net/DTD/sodipodi-0.dtd',
  'ns.adobe.com/AdobeIllustrator/10.0/',
  'www.bohemiancoding.com/sketch/ns',
]);
const URI_SCHEME_PREFIX_RE = /^https?:\/\//i;

/** Elements whose interior whitespace and text content must remain untouched. */
const PROTECTED_TAG_RE = /<(script|style|text|tspan|pre)(\s[^>]*)?>[\s\S]*?<\/\1\s*>|<!\[CDATA\[[\s\S]*?\]\]>/gi;
const XML_COMMENT_RE = /<!--[\s\S]*?-->/g;
const METADATA_BLOCK_RE = /<metadata(?:\s[^>]*)?>[\s\S]*?<\/metadata\s*>|<metadata(?:\s[^>]*)?\/>/gi;
const EMPTY_DEFS_RE = /<defs\s*\/>|<defs\s*>\s*<\/defs\s*>/gi;
const EDITOR_ELEMENT_RE = new RegExp(
  `<(?:${EDITOR_PREFIXES.join('|')}):[A-Za-z_][\\w.-]*(?:\\s[^>]*)?(?:\\/>|>[\\s\\S]*?<\\/(?:${EDITOR_PREFIXES.join('|')}):[A-Za-z_][\\w.-]*\\s*>)`,
  'gi'
);
const EDITOR_ATTR_RE = new RegExp(
  `\\s+(?:${EDITOR_PREFIXES.join('|')}):[A-Za-z_][\\w.-]*\\s*=\\s*(?:"[^"]*"|'[^']*')`,
  'gi'
);
const XMLNS_ATTR_RE = /\s+xmlns:([A-Za-z_][\w.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const GEOMETRY_ATTR_RE =
  /\b(d|points|x|y|x1|y1|x2|y2|cx|cy|r|rx|ry|width|height|transform|stroke-width)\s*=\s*("([^"]*)"|'([^']*)')/gi;
const LONG_FLOAT_RE = /(-?\d+\.\d{4,})/g;

function roundSvgFloat(raw: string): string {
  const num = Number(raw);
  if (!Number.isFinite(num)) return raw;
  const fixed = num.toFixed(3).replace(/\.?0+$/, '');
  return fixed === '-0' ? '0' : fixed;
}

function stripEditorXmlns(segment: string): string {
  return segment.replace(XMLNS_ATTR_RE, (full, prefix: string, dq: string | undefined, sq: string | undefined) => {
    const uri = dq ?? sq ?? '';
    const lowerPrefix = prefix.toLowerCase();
    if (
      EDITOR_NAMESPACE_SUFFIXES.has(uri.replace(URI_SCHEME_PREFIX_RE, '')) ||
      (EDITOR_PREFIXES as readonly string[]).includes(lowerPrefix)
    ) {
      return '';
    }
    return full;
  });
}

function optimizeSegment(segment: string): string {
  let out = segment;
  out = out.replace(XML_COMMENT_RE, '');
  out = out.replace(METADATA_BLOCK_RE, '');
  out = out.replace(EDITOR_ELEMENT_RE, '');
  out = out.replace(EDITOR_ATTR_RE, '');
  out = stripEditorXmlns(out);
  out = out.replace(EMPTY_DEFS_RE, '');
  out = out.replace(GEOMETRY_ATTR_RE, (_full, attr: string, quoted: string, dq: string | undefined, sq: string | undefined) => {
    const quote = quoted[0];
    const value = dq ?? sq ?? '';
    const trimmed = value.replace(LONG_FLOAT_RE, roundSvgFloat).replace(/\s+/g, ' ').trim();
    return `${attr}=${quote}${trimmed}${quote}`;
  });
  // Collapse inter-tag whitespace and redundant whitespace inside opening/closing tags.
  out = out.replace(/>\s+</g, '><');
  out = out.replace(/\s{2,}(?=[A-Za-z_:@])/g, ' ');
  out = out.replace(/\s+\/>/g, '/>');
  out = out.replace(/\s+>/g, '>');
  return out;
}

/**
 * Optimizes an SVG buffer losslessly under strict byte bounds.
 * Returns `{ buffer, optimized }` and never emits an output larger than the input.
 */
export function optimizeSvgBuffer(
  buffer: Buffer,
  signal?: AbortSignal
): { buffer: Buffer; optimized: boolean } {
  signal?.throwIfAborted();
  if (buffer.length === 0) {
    throw new ConversionFailedError('SVG optimization failed: input buffer is empty.');
  }
  if (buffer.length > MAX_SVG_OPTIMIZE_BYTES) {
    throw new PayloadLimitError(`SVG exceeds maximum optimization size of ${MAX_SVG_OPTIMIZE_BYTES} bytes.`);
  }
  const source = buffer.toString('utf8');
  if (!/<svg[\s>]/i.test(source)) {
    throw new ConversionFailedError('SVG optimization failed: input does not contain an <svg> root element.');
  }

  // Extract protected regions (<text>, <tspan>, <pre>, <style>, <script>, CDATA) so they are never altered.
  const placeholders: string[] = [];
  const tokenPrefix = '\uE000SVG_KEEP_';
  const masked = source.replace(PROTECTED_TAG_RE, (match) => {
    const id = placeholders.length;
    placeholders.push(match);
    return `${tokenPrefix}${id}\uE001`;
  });

  signal?.throwIfAborted();
  let optimized = optimizeSegment(masked).trim();

  // Restore protected blocks verbatim.
  if (placeholders.length > 0) {
    optimized = optimized.replace(/\uE000SVG_KEEP_(\d+)\uE001/g, (_m, idxStr: string) => placeholders[Number(idxStr)] ?? '');
  }

  const outBuffer = Buffer.from(optimized, 'utf8');
  if (outBuffer.length > 0 && outBuffer.length < buffer.length) {
    return { buffer: outBuffer, optimized: true };
  }
  return { buffer, optimized: false };
}
