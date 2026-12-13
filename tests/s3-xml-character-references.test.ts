import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import crypto from 'node:crypto';
import { StorageServiceError } from '../src/lib/storage/adapters/adapter-interface';
import { decodeXmlText, parseS3ErrorXml } from '../src/lib/storage/adapters/s3';
import { S3ObjectClient } from '../src/lib/storage/s3-object-client';
import { startS3StubServer, type S3StubServer } from './helpers/s3-stub-server';

/**
 * Regression for numeric character references in S3 answers. Servers built on Go's encoding/xml
 * write a quote as `&#34;` and an apostrophe as `&#39;`, where others write `&quot;`. The real-server
 * test leg answered a CompleteMultipartUpload with `<ETag>&#34;<md5>-3&#34;</ETag>`, and the client
 * returned the ETag with the entities still in it.
 *
 * Oracles, none from src/: the XML 1.0 specification (section 4.1 character references and the
 * `Char` production), Go's documented EscapeText output, and MD5 recomputed with node:crypto.
 */

const BUCKET = 'xml-entities';
const CREDENTIALS = { accessKeyId: 'AKIASTUBEXAMPLE00002', secretAccessKey: 'stub/Secret+Key/EXAMPLEKEY0000000000001' };
const REGION = 'us-east-1';
const UTF8 = 'utf-8';
const MALFORMED_XML_CODE = 'MalformedXML';

function md5Hex(...chunks: Buffer[]): string {
  return crypto.createHash('md5').update(Buffer.concat(chunks)).digest('hex'); // NOSONAR S4790: S3 ETag oracle, not a security control
}

function md5Bytes(data: Buffer): Buffer {
  return crypto.createHash('md5').update(data).digest(); // NOSONAR S4790: S3 ETag oracle, not a security control
}

describe('decodeXmlText', () => {
  it.each([
    ['a decimal reference to a quote', '&#34;ab&#34;', '"ab"'],
    ['a hexadecimal reference to a quote', '&#x22;ab&#x22;', '"ab"'],
    ['a decimal reference to an apostrophe', 'it&#39;s', "it's"],
    ['the whitespace controls Go escapes', 'a&#x9;b&#xA;c&#xD;d', 'a\tb\nc\rd'],
    ['a reference above the basic plane', '&#x1F600;', '\u{1F600}'],
    ['the last code point', '&#x10FFFF;', '\u{10FFFF}'],
    ['the last code point before the surrogates', '&#xD7FF;', '퟿'],
    ['the first code point after the surrogates', '&#xE000;', ''],
    ['upper-case hexadecimal digits', '&#x1f600;&#x1F600;', '\u{1F600}\u{1F600}'],
    ['the predefined entities together with references', '&lt;&#38;&amp;&gt;&quot;&apos;', '<&&>"\''],
    ['an escaped ampersand once, never twice', '&amp;#34; and &amp;quot;', '&#34; and &quot;'],
    ['text without references', 'plain/key name.txt', 'plain/key name.txt'],
  ])('decodes %s', (_name, input, expected) => {
    expect(decodeXmlText(input)).toBe(expected);
  });

  it.each([
    ['NUL', '&#0;'],
    ['a C0 control that XML 1.0 forbids', '&#8;'],
    ['vertical tab', '&#xB;'],
    ['a high surrogate', '&#xD800;'],
    ['a low surrogate', '&#xDFFF;'],
    ['the non-character U+FFFE', '&#xFFFE;'],
    ['the non-character U+FFFF', '&#xFFFF;'],
    ['a value past the last code point', '&#x110000;'],
    ['a decimal value past the last code point', '&#99999999;'],
    ['a reference with more digits than any code point needs', `&#${'0'.repeat(64)}34;`],
    ['a hexadecimal reference with more digits than any code point needs', `&#x${'0'.repeat(64)}22;`],
  ])('refuses a reference to %s with a typed MalformedXML error', (_name, input) => {
    let thrown: unknown;
    try {
      decodeXmlText(input);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(StorageServiceError);
    expect((thrown as StorageServiceError).code).toBe(MALFORMED_XML_CODE);
    expect((thrown as StorageServiceError).retryable).toBe(false);
  });
});

describe('parseS3ErrorXml', () => {
  it('decodes numeric references in an error document', () => {
    expect(parseS3ErrorXml('<Error><Code>NoSuchKey</Code><Message>no &#34;a&#34;&#x27;s key</Message></Error>')).toEqual({
      code: 'NoSuchKey',
      message: 'no "a"\'s key',
      requestId: undefined,
    });
  });

  it('yields nothing for an illegal reference, so the HTTP status alone decides the error', () => {
    expect(parseS3ErrorXml('<Error><Code>SlowDown</Code><Message>x&#0;y</Message></Error>')).toEqual({});
  });
});

describe('S3ObjectClient against a server that escapes XML like Go (&#34;, &#39;)', () => {
  let server: S3StubServer;
  let client: S3ObjectClient;

  beforeAll(async () => {
    server = await startS3StubServer({
      bucket: BUCKET,
      credentials: { [CREDENTIALS.accessKeyId]: CREDENTIALS.secretAccessKey },
      xmlStyle: 'numeric',
    });
  });

  afterAll(async () => {
    await server.close();
  });

  beforeEach(() => {
    server.objects.clear();
    server.uploads.clear();
    server.requests.length = 0;
    client = new S3ObjectClient({
      endpoint: server.url,
      region: REGION,
      bucket: BUCKET,
      ...CREDENTIALS,
      providerName: 's3',
      retryBaseDelayMs: 0,
      requestTimeoutMs: 5_000,
    });
  });

  it('lists keys that XML cannot carry, and keys with + and spaces, exactly as stored', async () => {
    const stored = ['listing/ctrl\u0001char.bin', 'listing/plus+and space.bin', 'listing/percent%41.bin'];
    for (const key of stored) {
      server.objects.set(key, { body: Buffer.from('x'), contentType: 'application/octet-stream', etag: `"${md5Hex(Buffer.from('x'))}"` });
    }
    const listed: string[] = [];
    for await (const object of client.listAll('listing/', 10)) listed.push(object.key);
    expect([...listed].sort()).toEqual([...stored].sort());
    const listRequest = server.requests.find((request) => request.query.get('list-type') === '2');
    expect(listRequest?.query.get('encoding-type')).toBe('url');
  });

  it('returns the multipart ETag without quotes or entities', async () => {
    const key = 'multipart/it\'s "quoted".bin';
    const first = Buffer.from('first part body');
    const second = Buffer.from('second part body');
    const uploadId = await client.createMultipartUpload(key);
    const one = await client.uploadPart(key, uploadId, 1, first);
    const two = await client.uploadPart(key, uploadId, 2, second);

    const result = await client.completeMultipartUpload(key, uploadId, [
      { partNumber: 1, etag: one.etag },
      { partNumber: 2, etag: two.etag },
    ]);

    expect(result.etag).toBe(`${md5Hex(Buffer.concat([md5Bytes(first), md5Bytes(second)]))}-2`);
  });

  it('lists keys and ETags exactly as stored', async () => {
    const keys = ['dir/it\'s.bin', 'dir/say "hi".bin', 'dir/a&b<c>.bin'];
    const body = Buffer.from('listed body');
    for (const key of keys) await client.putBuffer(key, body);

    const listed: Array<{ key: string; etag: string }> = [];
    for await (const object of client.listAll('dir/', 100)) listed.push({ key: object.key, etag: object.etag });

    expect(listed.map((object) => object.key).sort()).toEqual([...keys].sort());
    for (const object of listed) expect(object.etag).toBe(md5Hex(body));
  });

  it('lists the parts of an upload with plain ETags', async () => {
    const key = 'parts/it\'s.bin';
    const body = Buffer.from('part body');
    const uploadId = await client.createMultipartUpload(key);
    await client.uploadPart(key, uploadId, 1, body);

    const parts = await client.listParts(key, uploadId);

    expect(parts.map((part) => part.partNumber)).toEqual([1]);
    expect(parts[0].etag.replace(/"/g, '')).toBe(md5Hex(body));
    expect(Buffer.from(parts[0].etag, UTF8).includes('&')).toBe(false);
  });
});

describe('XmlSaxParser streaming and XML 1.0 / Namespaces 1.0 edge cases', () => {
  it('emits tags incrementally during write() with exact raw positions across BOM and CRLF', async () => {
    const { XmlSaxParser } = await import('../src/lib/xml/sax-parser');
    const doc = '\uFEFF<?xml version="1.0"?>\r\n<root><a id="1">hi</a><b/></root>';
    const parser = new XmlSaxParser({ position: true });
    const closedAt: Array<[string, number]> = [];
    parser.on('closetag', (tag) => closedAt.push([tag.name, parser.position]));

    const cut = doc.indexOf('</a>') + 4;
    parser.write(doc.slice(0, cut));
    // Must have fired before close() at the exact raw character offset.
    expect(closedAt).toEqual([['a', cut]]);

    parser.write(doc.slice(cut)).close();
    expect(closedAt).toEqual([
      ['a', cut],
      ['b', doc.indexOf('<b/>') + 4],
      ['root', doc.length],
    ]);
  });

  it('tracks multiline tag line numbers accurately and rejects prototype entities, cross-quote entities, EOF tags, and invalid namespaces', async () => {
    const { XmlSaxParser } = await import('../src/lib/xml/sax-parser');
    const { SaxesParser } = await import('saxes');

    const multiline = '<root\n  a="1">\n  <bad>\n</root>';
    let ourErr = '';
    const p1 = new XmlSaxParser({ position: true });
    p1.on('error', (e) => { ourErr = e.message; });
    p1.write(multiline).close();
    let saxesErr = '';
    const s1 = new SaxesParser();
    s1.on('error', (e) => { saxesErr = e.message; });
    s1.write(multiline).close();
    expect(ourErr.split(':')[0]).toBe(saxesErr.split(':')[0]);

    const invalidCases = [
      '<root>&toString;</root>',
      '<a x="foo&bar" y="a;b"/>',
      '<foo',
      '<foo a="1"',
      '<xmlns:foo/>',
      '<a xmlns:1="http://x"/>',
      '<a xmlns:p="http://x"><p:1/></a>',
      '<!DOCTYPEfoo><a/>',
    ];
    for (const xml of invalidCases) {
      const p = new XmlSaxParser({ xmlns: true });
      const opened: string[] = [];
      const errs: string[] = [];
      p.on('opentag', (t) => opened.push(t.name));
      p.on('error', (e) => errs.push(e.message));
      p.write(xml).close();
      expect(errs.length, xml).toBeGreaterThan(0);
      if (xml === '<foo' || xml === '<foo a="1"') expect(opened, xml).toEqual([]);
    }

    // Prototype attribute names and '>' inside DOCTYPE internal subset stay well-formed.
    const protoParser = new XmlSaxParser({ xmlns: false });
    let capturedAttrs: Record<string, string> = {};
    protoParser.on('opentag', (t) => { capturedAttrs = t.attributes; });
    protoParser.write('<!DOCTYPE root [ <!ELEMENT root EMPTY> ]><root __proto__="ok"/>').close();
    expect(Object.prototype.hasOwnProperty.call(capturedAttrs, '__proto__')).toBe(true);
    expect(capturedAttrs['__proto__']).toBe('ok');
  });

  it('produces identical events when fed 1 character at a time across surrogate pairs, CRLF, CDATA, and entities', async () => {
    const { XmlSaxParser } = await import('../src/lib/xml/sax-parser');
    const xml = '\uFEFF<?xml version="1.0"?>\r\n<r a="x&amp;y&#10;z">hi 😀\r\n<![CDATA[a]]> &lt;end&gt;</r>';
    const parser = new XmlSaxParser({ xmlns: true });
    const texts: string[] = [];
    const attrs: Record<string, string> = {};
    parser.on('opentag', (t) => {
      for (const [k, v] of Object.entries(t.attributes)) attrs[k] = v.value;
    });
    parser.on('text', (t) => texts.push(t));
    parser.on('cdata', (t) => texts.push(t));
    for (let i = 0; i < xml.length; i += 1) {
      parser.write(xml[i]);
    }
    parser.close();
    expect(attrs.a).toBe('x&y\nz');
    expect(texts.join('')).toBe('hi 😀\na <end>');
  });

  it('streams multi-megabyte XML comments in 64 KiB chunks in linear time with exact line, column, and position', async () => {
    const { XmlSaxParser } = await import('../src/lib/xml/sax-parser');
    const CHUNK_BYTES = 64 * 1024;
    const TOTAL_FILL = 4 * 1024 * 1024;
    const fillerChunk = ' '.repeat(CHUNK_BYTES);
    const tail = '--></r>';

    // Without a comment handler (the worksheet budget verification path).
    const noHandler = new XmlSaxParser({ xmlns: false, position: true });
    let closedRoot = false;
    noHandler.on('closetag', (t) => {
      if (t.name === 'r') closedRoot = true;
    });
    noHandler.write('<r><!--');
    let remaining = TOTAL_FILL;
    while (remaining > 0) {
      const len = Math.min(CHUNK_BYTES, remaining);
      noHandler.write(len === CHUNK_BYTES ? fillerChunk : ' '.repeat(len));
      remaining -= len;
    }
    noHandler.write(tail).close();
    expect(closedRoot).toBe(true);
    expect(noHandler.position).toBe(7 + TOTAL_FILL + tail.length);
    expect(noHandler.line).toBe(1);
    expect(noHandler.column).toBe(7 + TOTAL_FILL + tail.length);

    // With a comment handler subscribed and embedded newlines inside the comment.
    const withHandler = new XmlSaxParser({ xmlns: false, position: true });
    const comments: string[] = [];
    withHandler.on('comment', (text) => comments.push(text));
    withHandler.write('<r><!--alpha\n');
    for (let i = 0; i < 64; i += 1) {
      withHandler.write(fillerChunk);
    }
    withHandler.write('omega--></r>').close();
    expect(comments).toHaveLength(1);
    expect(comments[0].length).toBe('alpha\n'.length + 64 * CHUNK_BYTES + 'omega'.length);
    expect(comments[0].startsWith('alpha\n')).toBe(true);
    expect(comments[0].endsWith('omega')).toBe(true);
    expect(withHandler.line).toBe(2);
    expect(withHandler.column).toBe(64 * CHUNK_BYTES + 'omega--></r>'.length);
  });

  it('handles comment and CDATA chunk-boundary splits, CRLF, surrogate pairs, and malformed constructs', async () => {
    const { XmlSaxParser } = await import('../src/lib/xml/sax-parser');

    // Valid splits across chunk boundaries: '-', '--', '\r\n', and surrogate pairs.
    const splitCases: Array<{ chunks: string[]; expectedComments: string[] }> = [
      { chunks: ['<r><!--a-', '->b</r>'], expectedComments: ['a'] },
      { chunks: ['<r><!--a--', '>b</r>'], expectedComments: ['a'] },
      { chunks: ['<r><!----', '></r>'], expectedComments: [''] },
      { chunks: ['<r><!--a\r', '\nb\r-->\r', '\n</r>'], expectedComments: ['a\nb\n'] },
      { chunks: ['<r><!--hi \uD83D', '\uDE00 end--></r>'], expectedComments: ['hi 😀 end'] },
    ];
    for (const tc of splitCases) {
      const p = new XmlSaxParser({ xmlns: true });
      const comments: string[] = [];
      const errors: string[] = [];
      p.on('comment', (c) => comments.push(c));
      p.on('error', (e) => errors.push(e.message));
      for (const ch of tc.chunks) p.write(ch);
      p.close();
      expect(errors).toEqual([]);
      expect(comments).toEqual(tc.expectedComments);
    }

    // 1-char-at-a-time streaming for CDATA containing ']]]>' + CRLF + surrogate pair.
    const cdataStream = '<r><![CDATA[val\r\n😀]]]><![CDATA[tail]]></r>';
    const cp = new XmlSaxParser({ xmlns: true });
    const cdataOut: string[] = [];
    const cdataErrs: string[] = [];
    cp.on('cdata', (t) => cdataOut.push(t));
    cp.on('error', (e) => cdataErrs.push(e.message));
    for (let i = 0; i < cdataStream.length; i += 1) cp.write(cdataStream[i]);
    cp.close();
    expect(cdataErrs).toEqual([]);
    expect(cdataOut).toEqual(['val\n😀]', 'tail']);

    // Double-hyphen and unterminated comment/CDATA diagnostics across chunk splits.
    const invalidStreams: Array<{ chunks: string[]; match: RegExp }> = [
      { chunks: ['<r><!--a--', '-></r>'], match: /double hyphen "--"/ },
      { chunks: ['<r><!--a---', '></r>'], match: /double hyphen "--"/ },
      { chunks: ['<r><!----->', '</r>'], match: /double hyphen "--"/ },
      { chunks: ['<r><!-->', '</r>'], match: /unterminated comment/ },
      { chunks: ['<r><!--->', '</r>'], match: /unterminated comment/ },
      { chunks: ['<r><!--abc'], match: /unterminated comment/ },
      { chunks: ['<r><!--abc--'], match: /unterminated comment/ },
      { chunks: ['<r><![CDATA[unterminated'], match: /unterminated CDATA section/ },
      { chunks: ['<r><![CDATA[a]'], match: /unterminated CDATA section/ },
      { chunks: ['<r><!--', '\u0000', '--></r>'], match: /disallowed XML 1\.0 character/ },
    ];
    for (const tc of invalidStreams) {
      const p = new XmlSaxParser({ xmlns: false });
      const errs: string[] = [];
      p.on('error', (e) => errs.push(e.message));
      for (const ch of tc.chunks) p.write(ch);
      p.close();
      expect(errs.length, tc.chunks.join('')).toBeGreaterThan(0);
      expect(errs[0], tc.chunks.join('')).toMatch(tc.match);
    }
  });
});

describe('XmlSaxParser namespace scopes', () => {
  it('resolves prefixes declared on ancestors and shadowed below, and refuses an unbound prefix', async () => {
    const { XmlSaxParser } = await import('../src/lib/xml/sax-parser');
    const opened: [string, string][] = [];
    const errors: string[] = [];
    const parser = new XmlSaxParser({ xmlns: true });
    parser.on('opentag', (tag) => opened.push([tag.name, tag.uri]));
    parser.on('error', (e) => errors.push(e.message));
    parser.write('<r xmlns:a="u1" xmlns="d"><a:x xmlns:a="u2"><a:y/></a:x><a:z/><toString/></r>').close();
    expect(opened).toEqual([['r', 'd'], ['a:x', 'u2'], ['a:y', 'u2'], ['a:z', 'u1'], ['toString', 'd']]);
    const bad = new XmlSaxParser({ xmlns: true });
    const badErrors: string[] = [];
    bad.on('error', (e) => badErrors.push(e.message));
    bad.write('<r><constructor:x/></r>').close();
    expect(badErrors.join(' ')).toMatch(/unbound namespace prefix "constructor"/);
  });

  it('keeps a declaring element as cheap as its own declarations: 16,000 prefixes over 16,000 declaring children', async () => {
    const { XmlSaxParser } = await import('../src/lib/xml/sax-parser');
    const { expectNoHang } = await import('./helpers/timing');
    const n = 16_000;
    const decls = Array.from({ length: n }, (_, i) => ` xmlns:p${i}="u${i}"`).join('');
    const children = '<c xmlns:z="u"/>'.repeat(n);
    let opened = 0;
    // A copy of every binding per declaring element (N^2 property copies) took 2.4 s at 4,000 and grows fourfold per doubling.
    await expectNoHang('16,000 declaring children under 16,000 bindings', () => {
      const parser = new XmlSaxParser({ xmlns: true });
      parser.on('opentag', () => { opened += 1; });
      parser.write(`<r${decls}>${children}</r>`).close();
    });
    expect(opened).toBe(n + 1);
  });
});
