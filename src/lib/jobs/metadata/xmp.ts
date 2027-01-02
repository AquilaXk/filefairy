import { childElements, parseXmlTree, type XmlElement } from '../../conversions/xml-tree';
import { XmlSaxParser } from '../../xml/sax-parser';
import { escapeMarkupAttribute as escapeXml } from '../../text/escape';

/**
 * Reads the Dublin Core and basic XMP properties of an XMP packet, builds a new packet for a picture that has none,
 * and merges requested properties into an existing packet while preserving all unrelated namespaces and properties.
 * Packets are parsed with the bounded namespace-aware XML reader, which has no DTD and expands no external entities.
 */

const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const DC = 'http://purl.org/dc/elements/1.1/';
const XMP = 'http://ns.adobe.com/xap/1.0/';
const XMLNS_URI = 'http://www.w3.org/2000/xmlns/';
export const MAX_XMP_BYTES = 1024 * 1024;
const MAX_PACKET_BYTES = MAX_XMP_BYTES;
const MAX_LIST_ITEMS = 64;
const MAX_XMP_DEPTH = 64;
const MAX_XMP_ELEMENTS = 50_000;
const DEFAULT_LANGUAGE = 'x-default';

export type XmpValue = string | string[];

/** Thrown when an existing XMP packet is malformed or exceeds merge bounds. */
export class XmpFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'XmpFormatError';
  }
}

/** The property each name stands for: its namespace, its local name and whether it is a list (rdf:Bag or rdf:Seq) or a language alternative. */
const PROPERTIES = {
  Title: { uri: DC, local: 'title', shape: 'alt' },
  Description: { uri: DC, local: 'description', shape: 'alt' },
  Rights: { uri: DC, local: 'rights', shape: 'alt' },
  Creator: { uri: DC, local: 'creator', shape: 'seq' },
  Subject: { uri: DC, local: 'subject', shape: 'bag' },
  Format: { uri: DC, local: 'format', shape: 'text' },
  CreatorTool: { uri: XMP, local: 'CreatorTool', shape: 'text' },
  CreateDate: { uri: XMP, local: 'CreateDate', shape: 'text' },
  ModifyDate: { uri: XMP, local: 'ModifyDate', shape: 'text' },
  MetadataDate: { uri: XMP, local: 'MetadataDate', shape: 'text' },
  Label: { uri: XMP, local: 'Label', shape: 'text' },
  Rating: { uri: XMP, local: 'Rating', shape: 'text' },
} as const satisfies Record<string, { uri: string; local: string; shape: 'alt' | 'seq' | 'bag' | 'text' }>;

type XmpName = keyof typeof PROPERTIES;

/** The names of the XMP properties an edit can set. */
export const WRITABLE_XMP_FIELDS: readonly string[] = ['Title', 'Description', 'Rights', 'Creator', 'Subject', 'CreatorTool'];

function textOf(element: XmlElement): string {
  return element.children
    .map((child) => (typeof child === 'string' ? child : textOf(child)))
    .join('')
    .trim();
}

function listItems(element: XmlElement): XmlElement[] {
  const container = childElements(element).find((child) => child.uri === RDF && ['Alt', 'Seq', 'Bag'].includes(child.local));
  return container ? childElements(container, 'li', RDF).slice(0, MAX_LIST_ITEMS) : [];
}

function valueOf(element: XmlElement, shape: string): XmpValue | undefined {
  if (shape === 'text') {
    const text = textOf(element);
    return text === '' ? undefined : text;
  }
  const items = listItems(element);
  if (shape === 'alt') {
    const preferred = items.find((item) => item.attrs.get('lang') === DEFAULT_LANGUAGE) ?? items[0];
    return preferred === undefined ? undefined : textOf(preferred) || undefined;
  }
  const values = items.map(textOf).filter((value) => value !== '');
  return values.length === 0 ? undefined : values;
}

function propertyValue(element: XmlElement | undefined, shape: string): XmpValue | undefined {
  return element === undefined ? undefined : valueOf(element, shape);
}

/** The properties of the packet that `PROPERTIES` names; a packet that is not well-formed XML gives none. */
export function readXmp(packet: string): Record<string, XmpValue> {
  if (Buffer.byteLength(packet, 'utf8') > MAX_PACKET_BYTES) return {};
  let root: XmlElement;
  try {
    root = parseXmlTree(packet.replace(/^\uFEFF/, ''), 'XMP packet', 'XMP');
  } catch {
    return {};
  }
  const rdf = root.local === 'RDF' ? root : childElements(root).find((child) => child.uri === RDF && child.local === 'RDF');
  const out: Record<string, XmpValue> = {};
  for (const description of rdf ? childElements(rdf, 'Description', RDF) : []) {
    for (const [name, property] of Object.entries(PROPERTIES) as Array<[XmpName, (typeof PROPERTIES)[XmpName]]>) {
      if (name in out) continue;
      const attribute = description.attrs.get(`{${property.uri}}${property.local}`);
      const element = childElements(description, property.local, property.uri)[0];
      const value = attribute !== undefined && attribute !== '' ? attribute : propertyValue(element, property.shape);
      if (value !== undefined) out[name] = value;
    }
  }
  return out;
}

// eslint-disable-next-line no-control-regex -- the control characters XML 1.0 forbids
const XML_FORBIDDEN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/;

function validateWritableFields(fields: Readonly<Record<string, string | string[]>>): Array<[XmpName, string[]]> {
  const validated: Array<[XmpName, string[]]> = [];
  for (const [name, value] of Object.entries(fields)) {
    if (!WRITABLE_XMP_FIELDS.includes(name)) {
      throw new RangeError(`"${name}" is not a writable XMP field.`);
    }
    const items = Array.isArray(value) ? value : [value];
    if (items.length === 0) {
      throw new RangeError(`"${name}" requires at least one value.`);
    }
    if (items.length > MAX_LIST_ITEMS) {
      throw new RangeError(`"${name}" holds more than ${MAX_LIST_ITEMS} items.`);
    }
    if (items.some((item) => typeof item !== 'string' || XML_FORBIDDEN.test(item))) {
      throw new RangeError(`"${name}" holds a character that XML cannot carry.`);
    }
    validated.push([name as XmpName, items]);
  }
  return validated;
}

/** The XMP packet of `fields` (names from WRITABLE_XMP_FIELDS; a list takes an array), or null when `fields` sets nothing. */
export function buildXmp(fields: Readonly<Record<string, string | string[]>>): Buffer | null {
  const entries = validateWritableFields(fields);
  const parts: string[] = [];
  let tool = '';
  for (const [name, items] of entries) {
    const property = PROPERTIES[name];
    if (name === 'CreatorTool') tool = ` xmp:CreatorTool="${escapeXml(items[0])}"`;
    else if (property.shape === 'alt') {
      parts.push(`<dc:${property.local}><rdf:Alt><rdf:li xml:lang="${DEFAULT_LANGUAGE}">${escapeXml(items[0])}</rdf:li></rdf:Alt></dc:${property.local}>`);
    } else {
      const container = property.shape === 'seq' ? 'Seq' : 'Bag';
      parts.push(`<dc:${property.local}><rdf:${container}>${items.map((item) => `<rdf:li>${escapeXml(item)}</rdf:li>`).join('')}</rdf:${container}></dc:${property.local}>`);
    }
  }
  if (parts.length === 0 && tool === '') return null;
  const packet =
    '<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>' +
    '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="' + RDF + '">' +
    `<rdf:Description rdf:about="" xmlns:dc="${DC}" xmlns:xmp="${XMP}"${tool}>${parts.join('')}</rdf:Description>` +
    '</rdf:RDF></x:xmpmeta><?xpacket end="w"?>';
  const buf = Buffer.from(packet, 'utf8');
  if (buf.length > MAX_XMP_BYTES) {
    throw new RangeError(`XMP packet exceeds ${MAX_XMP_BYTES} bytes.`);
  }
  return buf;
}

interface RawXmlAttr {
  name: string;
  prefix: string;
  local: string;
  uri: string;
  value: string;
}

interface RawXmlElement {
  name: string;
  prefix: string;
  local: string;
  uri: string;
  attrs: RawXmlAttr[];
  children: RawXmlNode[];
  parent: RawXmlElement | null;
}

type RawXmlNode = RawXmlElement | string;

function parseRawXmpTree(xml: string): RawXmlElement {
  const parser = new XmlSaxParser({ xmlns: true, position: true, defaultXMLVersion: '1.0', forceXMLVersion: true });
  let root: RawXmlElement | null = null;
  let current: RawXmlElement | null = null;
  let depth = 0;
  let count = 0;

  parser.on('error', (err) => {
    throw new XmpFormatError(`The existing XMP packet is malformed XML (${err.message}).`);
  });
  parser.on('opentag', (tag) => {
    depth += 1;
    count += 1;
    if (depth > MAX_XMP_DEPTH) {
      throw new XmpFormatError(`The existing XMP packet nests deeper than ${MAX_XMP_DEPTH} levels.`);
    }
    if (count > MAX_XMP_ELEMENTS) {
      throw new XmpFormatError(`The existing XMP packet holds more than ${MAX_XMP_ELEMENTS} elements.`);
    }
    const attrs: RawXmlAttr[] = [];
    for (const key in tag.attributes) {
      if (!Object.prototype.hasOwnProperty.call(tag.attributes, key)) continue;
      const attr = tag.attributes[key];
      attrs.push({
        name: attr.name,
        prefix: attr.prefix,
        local: attr.local,
        uri: attr.uri,
        value: attr.value,
      });
    }
    const el: RawXmlElement = {
      name: tag.name,
      prefix: tag.prefix,
      local: tag.local,
      uri: tag.uri,
      attrs,
      children: [],
      parent: current,
    };
    if (current) current.children.push(el);
    else root = el;
    current = el;
  });
  parser.on('closetag', () => {
    depth -= 1;
    current = current ? current.parent : null;
  });
  const onText = (text: string): void => {
    if (!current) return;
    const last = current.children[current.children.length - 1];
    if (typeof last === 'string') current.children[current.children.length - 1] = last + text;
    else current.children.push(text);
  };
  parser.on('text', onText);
  parser.on('cdata', onText);

  parser.write(xml).close();
  if (!root) {
    throw new XmpFormatError('The existing XMP packet has no root element.');
  }
  return root;
}

function serializeRawXmlNode(node: RawXmlNode): string {
  if (typeof node === 'string') return escapeXml(node);
  const attrText = node.attrs.map((a) => ` ${a.name}="${escapeXml(a.value)}"`).join('');
  if (node.children.length === 0) return `<${node.name}${attrText}/>`;
  const inner = node.children.map(serializeRawXmlNode).join('');
  return `<${node.name}${attrText}>${inner}</${node.name}>`;
}

function findPrefixInScope(node: RawXmlElement, targetUri: string): string | undefined {
  let cursor: RawXmlElement | null = node;
  while (cursor !== null) {
    for (const attr of cursor.attrs) {
      if (attr.uri === XMLNS_URI && attr.prefix === 'xmlns' && attr.value === targetUri) {
        return attr.local;
      }
    }
    cursor = cursor.parent;
  }
  return undefined;
}

function ensureNamespacePrefix(description: RawXmlElement, targetUri: string, defaultPrefix: string): string {
  const existing = findPrefixInScope(description, targetUri);
  if (existing) return existing;
  description.attrs.push({
    name: `xmlns:${defaultPrefix}`,
    prefix: 'xmlns',
    local: defaultPrefix,
    uri: XMLNS_URI,
    value: targetUri,
  });
  return defaultPrefix;
}

function createRawElement(
  parent: RawXmlElement | null,
  prefix: string,
  local: string,
  uri: string,
  attrs: RawXmlAttr[] = [],
  children: RawXmlNode[] = []
): RawXmlElement {
  return {
    name: prefix ? `${prefix}:${local}` : local,
    prefix,
    local,
    uri,
    attrs,
    children,
    parent,
  };
}

function buildPropertyElement(
  parent: RawXmlElement,
  propPrefix: string,
  rdfPrefix: string,
  property: (typeof PROPERTIES)[XmpName],
  items: string[]
): RawXmlElement {
  const propEl = createRawElement(parent, propPrefix, property.local, property.uri);
  if (property.shape === 'text') {
    propEl.children.push(items[0]);
    return propEl;
  }
  if (property.shape === 'alt') {
    const altEl = createRawElement(propEl, rdfPrefix, 'Alt', RDF);
    const liEl = createRawElement(
      altEl,
      rdfPrefix,
      'li',
      RDF,
      [{ name: 'xml:lang', prefix: 'xml', local: 'lang', uri: 'http://www.w3.org/XML/1998/namespace', value: DEFAULT_LANGUAGE }],
      [items[0]]
    );
    altEl.children.push(liEl);
    propEl.children.push(altEl);
    return propEl;
  }
  const containerName = property.shape === 'seq' ? 'Seq' : 'Bag';
  const containerEl = createRawElement(propEl, rdfPrefix, containerName, RDF);
  for (const item of items) {
    containerEl.children.push(createRawElement(containerEl, rdfPrefix, 'li', RDF, [], [item]));
  }
  propEl.children.push(containerEl);
  return propEl;
}

/**
 * Merges `fields` into an existing XMP packet XML string while preserving all unrelated XMP namespaces,
 * descriptions, attributes, and properties (such as `photoshop:`, `xmpMM:`, `crs:`, `exif:`).
 * Fails closed on oversized packets, malformed XML, missing `rdf:RDF`, or invalid XML characters.
 */
export function mergeXmpPacket(existingXml: string, fields: Readonly<Record<string, string | string[]>>): Buffer {
  if (typeof existingXml !== 'string') {
    throw new XmpFormatError('The existing XMP packet must be a UTF-8 string.');
  }
  if (Buffer.byteLength(existingXml, 'utf8') > MAX_XMP_BYTES) {
    throw new XmpFormatError(`The existing XMP packet exceeds ${MAX_XMP_BYTES} bytes.`);
  }
  const entries = validateWritableFields(fields);
  const cleaned = existingXml.replace(/^\uFEFF/, '').trim();
  if (cleaned.length === 0) {
    throw new XmpFormatError('The existing XMP packet is empty.');
  }
  const root = parseRawXmpTree(cleaned);
  const rdf =
    root.uri === RDF && root.local === 'RDF'
      ? root
      : root.children.find((child): child is RawXmlElement => typeof child !== 'string' && child.uri === RDF && child.local === 'RDF');
  if (!rdf) {
    throw new XmpFormatError('The existing XMP packet does not contain an rdf:RDF element.');
  }

  const rdfPrefix = rdf.prefix || ensureNamespacePrefix(rdf, RDF, 'rdf');
  const descriptions = rdf.children.filter(
    (child): child is RawXmlElement => typeof child !== 'string' && child.uri === RDF && child.local === 'Description'
  );

  let primary = descriptions[0];
  if (!primary) {
    primary = createRawElement(rdf, rdfPrefix, 'Description', RDF, [
      { name: `${rdfPrefix}:about`, prefix: rdfPrefix, local: 'about', uri: RDF, value: '' },
    ]);
    rdf.children.push(primary);
    descriptions.push(primary);
  }

  for (const [name, items] of entries) {
    const property = PROPERTIES[name];
    // Remove any previous occurrence (attribute or element) of this property across all rdf:Description nodes.
    for (const desc of descriptions) {
      desc.attrs = desc.attrs.filter((attr) => !(attr.uri === property.uri && attr.local === property.local));
      desc.children = desc.children.filter(
        (child) => typeof child === 'string' || !(child.uri === property.uri && child.local === property.local)
      );
    }

    const defaultPrefix = property.uri === DC ? 'dc' : 'xmp';
    const propPrefix = ensureNamespacePrefix(primary, property.uri, defaultPrefix);
    if (name === 'CreatorTool') {
      primary.attrs.push({
        name: `${propPrefix}:${property.local}`,
        prefix: propPrefix,
        local: property.local,
        uri: property.uri,
        value: items[0],
      });
    } else {
      primary.children.push(buildPropertyElement(primary, propPrefix, rdfPrefix, property, items));
    }
  }

  const body = serializeRawXmlNode(root);
  const packet = `<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>${body}<?xpacket end="w"?>`;
  const out = Buffer.from(packet, 'utf8');
  if (out.length > MAX_XMP_BYTES) {
    throw new RangeError(`Merged XMP packet exceeds ${MAX_XMP_BYTES} bytes.`);
  }
  return out;
}
