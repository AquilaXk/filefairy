/*
 * Port of crates/ezdwf-core/src/package/xml.rs from github.com/monozukuri-ai/ezdwf
 * (commit ec8548d0ca7fba4355d8611e0474afde2bc1c446), MIT License,
 * Copyright (c) 2026 neka-nat. The licence text is in the LICENSE file of this directory; see also NOTICE and docs/licensing.md.
 *
 * The Rust code pulls events from quick-xml; this port runs the repository's SAX parser over the document first and keeps its events in a list that the
 * callers walk in the same loops (`start`, `empty`, `end`, `text`, `doctype`).
 */
import { XmlSaxParser } from '../../../xml/sax-parser';
import { DwfError, dwfErrors } from './dwf-error';

export type XmlEvent =
  | { type: 'start'; name: string; attributes: Map<string, string>; position: number }
  | { type: 'empty'; name: string; attributes: Map<string, string>; position: number }
  | { type: 'end'; name: string; position: number }
  | { type: 'text'; text: string; position: number }
  | { type: 'doctype'; position: number };

const UTF8_BOM = [0xef, 0xbb, 0xbf];

function startsWithBytes(xml: Uint8Array, prefix: number[]): boolean {
  if (xml.length < prefix.length) return false;
  for (let index = 0; index < prefix.length; index += 1) if (xml[index] !== prefix[index]) return false;
  return true;
}

/** Normalizes a UTF-16 document to UTF-8 bytes, strips a UTF-8 BOM, and refuses UTF-32 and oversized documents. */
export function normalizeXmlEncoding(xml: Uint8Array, document: string, maxSize: number): Uint8Array {
  if (xml.length > maxSize) throw dwfErrors.xmlSizeLimitExceeded(document, xml.length, maxSize);
  if (startsWithBytes(xml, [0x00, 0x00, 0xfe, 0xff]) || startsWithBytes(xml, [0xff, 0xfe, 0x00, 0x00])) {
    throw dwfErrors.invalidXml(document, 'UTF-32 XML is not supported');
  }
  if (startsWithBytes(xml, UTF8_BOM)) return xml.subarray(3);

  let bytes: Uint8Array;
  let littleEndian: boolean;
  if (startsWithBytes(xml, [0xff, 0xfe])) {
    bytes = xml.subarray(2);
    littleEndian = true;
  } else if (startsWithBytes(xml, [0xfe, 0xff])) {
    bytes = xml.subarray(2);
    littleEndian = false;
  } else if (startsWithBytes(xml, [0x3c, 0])) {
    bytes = xml;
    littleEndian = true;
  } else if (startsWithBytes(xml, [0, 0x3c])) {
    bytes = xml;
    littleEndian = false;
  } else {
    return xml;
  }
  if (bytes.length % 2 !== 0) throw dwfErrors.invalidXml(document, 'UTF-16 XML has an odd byte length');

  const units = new Uint16Array(bytes.length / 2);
  for (let index = 0; index < units.length; index += 1) {
    units[index] = littleEndian ? bytes[2 * index] | (bytes[2 * index + 1] << 8) : (bytes[2 * index] << 8) | bytes[2 * index + 1];
  }
  let text = '';
  const chunk = 8192;
  for (let start = 0; start < units.length; start += chunk) {
    text += String.fromCharCode(...units.subarray(start, Math.min(start + chunk, units.length)));
  }
  if (!text.isWellFormed()) throw dwfErrors.invalidXml(document, 'invalid UTF-16 XML: lone surrogate');
  text = rewriteXmlDeclarationEncoding(text);
  const decoded = Buffer.from(text, 'utf-8');
  if (decoded.length > maxSize) throw dwfErrors.xmlSizeLimitExceeded(document, decoded.length, maxSize);
  return decoded;
}

function rewriteXmlDeclarationEncoding(text: string): string {
  if (!text.startsWith('<?xml')) return text;
  const declarationEnd = text.indexOf('?>');
  if (declarationEnd < 0) return text;
  const declaration = text.slice(0, declarationEnd);
  const lower = declaration.toLowerCase();
  const encodingOffset = lower.indexOf('encoding');
  if (encodingOffset < 0) return text;
  const equalsOffset = declaration.slice(encodingOffset + 'encoding'.length).indexOf('=');
  if (equalsOffset < 0) return text;
  const valueOffset = encodingOffset + 'encoding'.length + equalsOffset + 1;
  const quoteMatch = /['"]/.exec(declaration.slice(valueOffset));
  if (!quoteMatch) return text;
  const quoteStart = valueOffset + quoteMatch.index;
  const quote = declaration[quoteStart];
  const quoteEndOffset = declaration.slice(quoteStart + 1).indexOf(quote);
  if (quoteEndOffset < 0) return text;
  const valueStart = quoteStart + 1;
  const valueEnd = valueStart + quoteEndOffset;
  return text.slice(0, valueStart) + 'UTF-8' + text.slice(valueEnd);
}

/** The local part of a qualified XML name. */
export function localName(name: string): string {
  const colon = name.lastIndexOf(':');
  return colon < 0 ? name : name.slice(colon + 1);
}

/**
 * Reads a document into events with the repository's SAX parser. Whitespace-only text is dropped (`trim_text`), the attribute keys are local names, and a
 * DOCTYPE becomes an event so that the callers refuse it.
 */
export function readXmlEvents(xml: Uint8Array, document: string): XmlEvent[] {
  const parser = new XmlSaxParser({ xmlns: false, position: true, defaultXMLVersion: '1.0', forceXMLVersion: true });
  const events: XmlEvent[] = [];
  let failure: Error | null = null;
  parser.on('opentag', (tag) => {
    const attributes = new Map<string, string>();
    for (const [key, value] of Object.entries(tag.attributes)) attributes.set(localName(key), value);
    events.push({ type: tag.isSelfClosing ? 'empty' : 'start', name: localName(tag.name), attributes, position: parser.position });
  });
  parser.on('closetag', (tag) => {
    if (!tag.isSelfClosing) events.push({ type: 'end', name: localName(tag.name), position: parser.position });
  });
  const onText = (text: string) => {
    const trimmed = text.trim();
    if (trimmed !== '') events.push({ type: 'text', text: trimmed, position: parser.position });
  };
  parser.on('text', onText);
  parser.on('cdata', onText);
  parser.on('doctype', () => events.push({ type: 'doctype', position: parser.position }));
  parser.on('error', (error) => {
    failure = error;
  });
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(xml);
  } catch (error) {
    throw dwfErrors.invalidXml(document, `invalid UTF-8: ${(error as Error).message}`);
  }
  // Some writers pad the manifest with NUL bytes after the root element; quick-xml reads them as text outside the root, the SAX parser refuses the character.
  text = text.replace(/\u0000+$/, '');
  try {
    parser.write(text);
    parser.close();
  } catch (error) {
    if (error instanceof DwfError) throw error;
    failure = failure ?? (error as Error);
  }
  if (failure !== null) throw dwfErrors.invalidXml(document, `${(failure as Error).message} at byte offset ${parser.position}`);
  return events;
}

export function requiredAttribute(values: Map<string, string>, key: string, document: string, element: string): string {
  const value = values.get(key);
  if (value === undefined) throw dwfErrors.invalidXml(document, `${element} is missing required ${JSON.stringify(key)} attribute`);
  return value;
}
